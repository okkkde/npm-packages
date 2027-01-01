import { isObjectRecord, isRecordLike } from '../core/index.js';
import type { CoreClockInternal } from '../core/index.js';
import { isAnyFn, readWxGlobal } from './host.js';
import type { AnyFn } from './host.js';

interface WxRequestWrapSession {
  active: boolean;
  refCount: number;
  target: Record<string, unknown>;
  originalFn: AnyFn;
  hadOwnProperty: boolean;
  originalDescriptor: PropertyDescriptor | undefined;
  wrappedFn: AnyFn;
}

function canSafelyInstallRequestProperty(
  target: Record<string, unknown>,
  ownDescriptor: PropertyDescriptor | undefined,
): boolean {
  if (ownDescriptor !== undefined) {
    if (ownDescriptor.configurable === true) {
      return true;
    }
    const isDataProperty = 'value' in ownDescriptor || 'writable' in ownDescriptor;
    return isDataProperty && ownDescriptor.writable === true;
  }
  return Object.isExtensible(target);
}

function writeWrappedRequestProperty(
  target: Record<string, unknown>,
  ownDescriptor: PropertyDescriptor | undefined,
  wrappedFn: AnyFn,
): boolean {
  try {
    if (ownDescriptor === undefined) {
      Object.defineProperty(target, 'request', {
        value: wrappedFn,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      return true;
    }

    if (ownDescriptor.configurable === true) {
      Object.defineProperty(target, 'request', {
        value: wrappedFn,
        writable: true,
        enumerable: ownDescriptor.enumerable === true,
        configurable: true,
      });
      return true;
    }

    Object.defineProperty(target, 'request', {
      value: wrappedFn,
    });
    return true;
  } catch {
    return false;
  }
}

function restoreWrappedRequestProperty(session: WxRequestWrapSession): void {
  let currentOwn: PropertyDescriptor | undefined;
  try {
    currentOwn = Object.getOwnPropertyDescriptor(session.target, 'request');
  } catch {
    return;
  }

  if (currentOwn === undefined || currentOwn.value !== session.wrappedFn) {
    // 已被外部再次包装或替换，不夺回控制权
    return;
  }

  try {
    if (!session.hadOwnProperty) {
      Reflect.deleteProperty(session.target, 'request');
      return;
    }
    const originalDescriptor = session.originalDescriptor;
    if (originalDescriptor === undefined) {
      return;
    }
    if (originalDescriptor.configurable === true) {
      Object.defineProperty(session.target, 'request', originalDescriptor);
      return;
    }
    Object.defineProperty(session.target, 'request', {
      value: originalDescriptor.value,
    });
  } catch {
    // 尽力恢复原属性描述符，失败时保持包装处于失活透传状态
  }
}

function attachHeadersListener(task: unknown, session: WxRequestWrapSession, clock: CoreClockInternal): void {
  if (!isRecordLike(task)) {
    return;
  }

  let onHeadersFn: unknown;
  try {
    onHeadersFn = task['onHeadersReceived'];
  } catch {
    return;
  }

  if (!session.active || !isAnyFn(onHeadersFn)) {
    return;
  }

  let settled = false;
  const canCommit = (): boolean => {
    if (!session.active || settled) {
      return false;
    }
    // 校验完成后、发布通知前占用本任务唯一的校时机会。
    settled = true;
    return true;
  };

  const handleHeadersReceived = (result: unknown): void => {
    if (!session.active || settled) {
      return;
    }
    let rawHeader: unknown;
    try {
      if (!isObjectRecord(result)) {
        return;
      }
      rawHeader = result['header'];
    } catch {
      return;
    }

    if (!session.active || settled || rawHeader === undefined) {
      return;
    }

    try {
      if (!clock.applyHeaders(rawHeader, { canCommit })) {
        return;
      }
    } catch {
      return;
    }

    try {
      const offHeadersFn = task['offHeadersReceived'];
      if (isAnyFn(offHeadersFn)) {
        Reflect.apply(offHeadersFn, task, [handleHeadersReceived]);
      }
    } catch {
      // 仅尝试移除本包具名监听，永不调用无参 offHeadersReceived
    }
  };

  try {
    Reflect.apply(onHeadersFn, task, [handleHeadersReceived]);
  } catch {
    // 监听注册失败不得影响业务请求和原任务返回
  }
}

export function createWxRequestSyncer(clock: CoreClockInternal): () => (() => void) | undefined {
  let activeSession: WxRequestWrapSession | undefined = undefined;

  function createReleaser(session: WxRequestWrapSession): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      if (!session.active) {
        return;
      }
      session.refCount -= 1;
      if (session.refCount > 0) {
        return;
      }
      session.active = false;
      if (activeSession === session) {
        activeSession = undefined;
      }
      restoreWrappedRequestProperty(session);
    };
  }

  return function syncByWxRequest(): (() => void) | undefined {
    const wxHost = readWxGlobal();
    if (wxHost === undefined) {
      return undefined;
    }

    if (activeSession !== undefined && activeSession.active && activeSession.target === wxHost) {
      activeSession.refCount += 1;
      return createReleaser(activeSession);
    }

    let currentRequest: unknown;
    try {
      currentRequest = wxHost['request'];
    } catch {
      return undefined;
    }

    if (!isAnyFn(currentRequest)) {
      return undefined;
    }

    let ownDescriptor: PropertyDescriptor | undefined;
    try {
      ownDescriptor = Object.getOwnPropertyDescriptor(wxHost, 'request');
    } catch {
      return undefined;
    }

    if (!canSafelyInstallRequestProperty(wxHost, ownDescriptor)) {
      return undefined;
    }

    const session: WxRequestWrapSession = {
      active: true,
      refCount: 1,
      target: wxHost,
      originalFn: currentRequest,
      hadOwnProperty: ownDescriptor !== undefined,
      originalDescriptor: ownDescriptor,
      wrappedFn: () => undefined,
    };

    const wrappedFn: AnyFn = function (this: unknown, ...args: unknown[]): unknown {
      const task = Reflect.apply(session.originalFn, this, args);
      if (!session.active) {
        return task;
      }
      attachHeadersListener(task, session, clock);
      return task;
    };

    session.wrappedFn = wrappedFn;

    if (!writeWrappedRequestProperty(wxHost, ownDescriptor, wrappedFn)) {
      session.active = false;
      return undefined;
    }

    activeSession = session;
    return createReleaser(session);
  };
}
