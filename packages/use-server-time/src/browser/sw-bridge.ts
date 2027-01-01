import { isObjectRecord, isValidTimestampMs } from '../core/index.js';
import type { BrowserDocumentLike, BrowserLocationLike, BrowserServiceWorkerContainerLike } from './types.js';

export function resolveBaseDirectoryPath(
  doc: BrowserDocumentLike | undefined,
  loc: BrowserLocationLike | undefined,
): string | undefined {
  const baseCandidate =
    doc !== undefined && typeof doc.baseURI === 'string' && doc.baseURI.length > 0
      ? doc.baseURI
      : loc !== undefined && typeof loc.href === 'string' && loc.href.length > 0
        ? loc.href
        : undefined;

  if (baseCandidate === undefined) {
    return undefined;
  }

  try {
    const baseDirUrl = new URL('./', baseCandidate);
    if (baseDirUrl.protocol !== 'http:' && baseDirUrl.protocol !== 'https:') {
      return undefined;
    }
    return baseDirUrl.pathname;
  } catch {
    return undefined;
  }
}

export function extractValidServiceWorkerTime(
  event: unknown,
  controller: unknown,
  expectedMessageType: string | undefined,
): number | undefined {
  if (controller === null || controller === undefined || expectedMessageType === undefined) {
    return undefined;
  }
  if (!isObjectRecord(event)) {
    return undefined;
  }
  if (event['source'] !== controller) {
    return undefined;
  }
  const payload = event['data'];
  if (!isObjectRecord(payload)) {
    return undefined;
  }
  if (payload['type'] !== expectedMessageType) {
    return undefined;
  }
  const nested = payload['data'];
  if (!isObjectRecord(nested)) {
    return undefined;
  }
  const swTime = nested['time'];
  if (!isValidTimestampMs(swTime)) {
    return undefined;
  }
  return swTime;
}

export function attachServiceWorkerBridge(
  getServiceWorker: () => BrowserServiceWorkerContainerLike | undefined,
  getDocument: () => BrowserDocumentLike | undefined,
  getLocation: () => BrowserLocationLike | undefined,
  onValidTime: (serverTimeMs: number) => void,
): () => void {
  let container: BrowserServiceWorkerContainerLike | undefined = undefined;
  try {
    container = getServiceWorker();
  } catch {
    return () => {};
  }
  if (
    container === undefined ||
    typeof container.addEventListener !== 'function' ||
    typeof container.removeEventListener !== 'function'
  ) {
    return () => {};
  }

  let detached = false;
  const handleMessage = (event: unknown): void => {
    if (detached) return;
    let controller: unknown = undefined;
    try {
      controller = container?.controller;
    } catch {
      return;
    }
    const baseDirPath = resolveBaseDirectoryPath(getDocument(), getLocation());
    const expectedType = baseDirPath !== undefined ? `${baseDirPath}server-time` : undefined;
    const swTime = extractValidServiceWorkerTime(event, controller, expectedType);
    if (swTime !== undefined) {
      onValidTime(swTime);
    }
  };

  const detach = (): void => {
    if (detached) {
      return;
    }
    detached = true;
    try {
      container?.removeEventListener('message', handleMessage);
    } catch {
      // 忽略清理阶段异常
    }
  };
  try {
    container.addEventListener('message', handleMessage);
  } catch {
    detach();
  }
  return detach;
}
