import { isObjectRecord, isValidTimestampMs } from '../core/index.js';
import type { AutoSampleObservation } from '../core/index.js';
import type { BrowserDocumentLike, BrowserLocationLike, BrowserServiceWorkerContainerLike } from './types.js';

export function resolveBaseDirectoryPath(
  doc: BrowserDocumentLike | undefined,
  loc: BrowserLocationLike | undefined,
): string | undefined {
  const documentBase = doc?.baseURI;
  const baseCandidate = typeof documentBase === 'string' && documentBase.length > 0 ? documentBase : loc?.href;
  if (typeof baseCandidate !== 'string' || baseCandidate.length === 0) {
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
  observe: () => AutoSampleObservation | undefined,
  isCurrent: () => boolean,
): () => void {
  let container: BrowserServiceWorkerContainerLike | undefined = undefined;
  try {
    container = getServiceWorker();
  } catch {
    return () => {};
  }
  if (container === undefined) {
    return () => {};
  }
  const workerContainer = container;

  let attached = false;
  let detached = false;
  let nextWorkerId = 0;
  const workerIds = new WeakMap<object, number>();
  const observedEvents = new WeakSet<object>();
  const readExpectedType = (): string | undefined => {
    const baseDirPath = resolveBaseDirectoryPath(getDocument(), getLocation());
    return baseDirPath !== undefined ? `${baseDirPath}server-time` : undefined;
  };
  const handleMessage = (event: unknown): void => {
    if (!attached || detached || !isCurrent() || !isObjectRecord(event) || observedEvents.has(event)) return;
    observedEvents.add(event);
    try {
      const observation = observe();
      if (observation === undefined || detached || !isCurrent()) return;
      const controller = workerContainer.controller;
      if (!isObjectRecord(controller)) return;
      const expectedType = readExpectedType();
      if (expectedType === undefined) return;
      const timestampMs = extractValidServiceWorkerTime(event, controller, expectedType);
      if (timestampMs === undefined) return;
      let workerId = workerIds.get(controller);
      if (workerId === undefined) {
        workerId = ++nextWorkerId;
        workerIds.set(controller, workerId);
      }
      observation.commit(
        { kind: 'timestamp', timestampMs },
        {
          source: `${workerId}:${expectedType}`,
          restartTicker: true,
          canCommit: () =>
            !detached &&
            isCurrent() &&
            readExpectedType() === expectedType &&
            getServiceWorker() === workerContainer &&
            workerContainer.controller === controller &&
            !detached &&
            isCurrent(),
        },
      );
    } catch {
      // 消息或宿主属性读取失败不影响校时之外的监听器。
    }
  };

  const detach = (): void => {
    if (detached) {
      return;
    }
    detached = true;
    try {
      workerContainer.removeEventListener('message', handleMessage);
    } catch {
      // 忽略清理阶段异常
    }
  };
  try {
    if (
      typeof workerContainer.addEventListener === 'function' &&
      typeof workerContainer.removeEventListener === 'function'
    ) {
      workerContainer.addEventListener('message', handleMessage);
      attached = true;
    }
  } catch {
    detach();
  }
  return detach;
}
