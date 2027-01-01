import { isObjectRecord, isRecordLike, normalizeHttpOrigin } from '../core/index.js';
import type { AutoSampleBinding, AutoSampleRequest, CoreClockInternal, ServerTimeSyncOptions } from '../core/index.js';
import { selectAutomaticResponseCandidate } from '../core/response.js';
import { equalServerTimeSyncOptions, normalizeServerTimeSyncOptions } from '../core/sync-options.js';
import type { NormalizedServerTimeSyncOptions } from '../core/sync-options.js';
import { isAnyFn, readWxGlobal } from './host.js';
import type { AnyFn } from './host.js';
import { withRequestCallbacks } from './request-callbacks.js';

interface WxRequestWrapSession {
  active: boolean;
  refCount: number;
  target: Record<string, unknown>;
  originalDescriptor: PropertyDescriptor | undefined;
  wrappedFn: AnyFn;
  binding: AutoSampleBinding;
  options: NormalizedServerTimeSyncOptions;
}

interface BindingAttempt {
  options: NormalizedServerTimeSyncOptions;
  pendingCount: number;
  session?: WxRequestWrapSession;
}

function canSafelyInstallRequestProperty(
  target: Record<string, unknown>,
  ownDescriptor: PropertyDescriptor | undefined,
): boolean {
  if (ownDescriptor !== undefined) {
    return ownDescriptor.configurable === true || ownDescriptor.writable === true;
  }
  return Object.isExtensible(target);
}

function writeWrappedRequestProperty(session: WxRequestWrapSession): void {
  const { target, originalDescriptor, wrappedFn } = session;
  if (originalDescriptor?.configurable === false) {
    Object.defineProperty(target, 'request', { value: wrappedFn });
    return;
  }
  Object.defineProperty(target, 'request', {
    value: wrappedFn,
    writable: true,
    enumerable: originalDescriptor?.enumerable ?? true,
    configurable: true,
  });
}

function holdsRequestProperty(session: WxRequestWrapSession): boolean {
  const exposedRequest: unknown = session.target['request'];
  return (
    exposedRequest === session.wrappedFn &&
    Object.getOwnPropertyDescriptor(session.target, 'request')?.value === session.wrappedFn
  );
}

function restoreWrappedRequestProperty(session: WxRequestWrapSession): void {
  if (Object.getOwnPropertyDescriptor(session.target, 'request')?.value !== session.wrappedFn) {
    return;
  }
  if (session.originalDescriptor === undefined) {
    Reflect.deleteProperty(session.target, 'request');
    return;
  }
  Object.defineProperty(session.target, 'request', session.originalDescriptor);
}

function sameRequestDescriptor(before: PropertyDescriptor | undefined, after: PropertyDescriptor | undefined): boolean {
  if (before === undefined || after === undefined) {
    return before === after;
  }
  return (
    before.configurable === after.configurable &&
    before.enumerable === after.enumerable &&
    before.writable === after.writable &&
    Object.is(before.value, after.value) &&
    before.get === after.get &&
    before.set === after.set
  );
}

function getRequestSource(options: unknown): string | undefined {
  try {
    if (isObjectRecord(options)) {
      return normalizeHttpOrigin(Object.getOwnPropertyDescriptor(options, 'url')?.value);
    }
  } catch {
    // 不为不可安全识别的来源执行取值器或影响业务。
  }
  return undefined;
}

function mayHaveRedirected(response: unknown): boolean {
  try {
    if (!isObjectRecord(response)) {
      return false;
    }
    const status = Object.getOwnPropertyDescriptor(response, 'statusCode');
    const code: unknown = status?.value;
    if (status !== undefined && !('value' in status)) {
      return true;
    }
    if (code === 301 || code === 302 || code === 303 || code === 307 || code === 308) {
      return true;
    }
    const profile = Object.getOwnPropertyDescriptor(response, 'profile');
    if (profile !== undefined && !('value' in profile)) {
      return true;
    }
    const value: unknown = profile?.value;
    if (isObjectRecord(value)) {
      // 微信可提供重定向时刻，但不提供最终 URL。
      for (const name of ['redirectStart', 'redirectEnd']) {
        const marker = Object.getOwnPropertyDescriptor(value, name);
        if (marker !== undefined && (!('value' in marker) || marker.value !== 0)) {
          return true;
        }
      }
    }
  } catch {
    return true;
  }
  return false;
}

interface WxSampleContext {
  clock: CoreClockInternal;
  session: WxRequestWrapSession;
  request: AutoSampleRequest;
  canCommit: () => boolean;
}

/** 返回 false 时，头事件仍可用下一次普通候选。 */
function sampleResponse(
  context: WxSampleContext,
  response: unknown,
  onTerminal: () => void,
  useBody: boolean,
): boolean {
  const { clock, session, request, canCommit } = context;
  try {
    const observation = clock.observeAutoSample(session.binding, request);
    if (observation === undefined) {
      return true;
    }
    const candidate = selectAutomaticResponseCandidate({
      readHeaders: () => (isObjectRecord(response) ? response['header'] : undefined),
      readBody: useBody ? () => (isObjectRecord(response) ? response['data'] : undefined) : undefined,
      options: session.options,
      receivedAtMs: observation.receivedAtMs,
    });
    if (candidate.kind === 'unusable') {
      return false;
    }
    onTerminal();
    if (candidate.kind === 'timestamp' || candidate.kind === 'date') {
      const commitOptions =
        candidate.kind === 'date' && mayHaveRedirected(response) ? { canCommit, source: undefined } : { canCommit };
      observation.commit(candidate, commitOptions);
    }
  } catch {
    // 校时读取或提交异常不影响业务回调。
  }
  return true;
}

function attachHeadersListener(task: unknown, context: WxSampleContext): void {
  if (!isRecordLike(task)) {
    return;
  }
  let onHeadersFn: unknown;
  try {
    onHeadersFn = task['onHeadersReceived'];
  } catch {
    return;
  }
  if (!context.session.active || !isAnyFn(onHeadersFn)) {
    return;
  }

  let state: 'waiting' | 'observing' | 'closed' = 'waiting';
  let registering = true;

  function removeOwnListener(): void {
    try {
      const offHeadersFn = taskRecord['offHeadersReceived'];
      if (isAnyFn(offHeadersFn)) {
        Reflect.apply(offHeadersFn, taskRecord, [handleHeadersReceived]);
      }
    } catch {
      // 只移除本包的具名监听。
    }
  }

  const taskRecord = task;
  const isClosed = (): boolean => state === 'closed';
  function close(): void {
    state = 'closed';
  }

  function handleHeadersReceived(response: unknown): void {
    if (state !== 'waiting') {
      return;
    }
    if (context.session.active) {
      state = 'observing';
      if (!sampleResponse(context, response, close, false) && context.session.active) {
        state = 'waiting';
        return;
      }
    }
    close();
    if (!registering) {
      removeOwnListener();
    }
  }

  try {
    Reflect.apply(onHeadersFn, taskRecord, [handleHeadersReceived]);
  } catch {
    close();
  } finally {
    registering = false;
    if (isClosed()) {
      removeOwnListener();
    }
  }
}

export function createWxRequestSyncer(
  clock: CoreClockInternal,
): (options?: ServerTimeSyncOptions) => (() => void) | undefined {
  let activeSession: WxRequestWrapSession | undefined;
  let pending: BindingAttempt | undefined;
  const restoring = new WeakSet<object>();

  function deactivate(session: WxRequestWrapSession): void {
    session.active = false;
    if (activeSession === session) {
      activeSession = undefined;
    }
    clock.releaseAutoSampleBinding(session.binding);
    restoring.add(session.target);
    try {
      restoreWrappedRequestProperty(session);
    } catch {
      // 持有关系不可确认或属性无法恢复时，旧包装保持透传。
    } finally {
      restoring.delete(session.target);
    }
  }

  function retain(attempt: BindingAttempt): () => void {
    if (attempt.session === undefined) {
      attempt.pendingCount += 1;
    } else {
      attempt.session.refCount += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const session = attempt.session;
      if (session === undefined) {
        attempt.pendingCount -= 1;
      } else if (session.active) {
        session.refCount -= 1;
        if (session.refCount === 0) {
          deactivate(session);
        }
      }
    };
  }

  function invokeRequest(
    session: WxRequestWrapSession,
    originalRequest: AnyFn,
    receiver: unknown,
    args: unknown[],
  ): unknown {
    if (!session.active) {
      return Reflect.apply(originalRequest, receiver, args);
    }

    const canCommit = (): boolean => {
      if (activeSession !== session) {
        return false;
      }
      const target = readWxGlobal();
      // 外层包装的实际转调仍属于该代。核对宿主时可能重入并末退。
      return target === session.target && activeSession === session && session.active;
    };

    if (session.options.getTimestampFromBody === undefined) {
      const source = getRequestSource(args[0]);
      const request = session.active ? clock.beginAutoRequest(session.binding, source) : undefined;
      const task: unknown = Reflect.apply(originalRequest, receiver, args);
      if (request !== undefined && session.active) {
        attachHeadersListener(task, { clock, session, request, canCommit });
      }
      return task;
    }

    let open = true;
    let request: AutoSampleRequest | undefined;
    const close = (): void => {
      open = false;
    };
    const wrappedOptions = withRequestCallbacks(
      args[0],
      (response) => {
        if (!open || request === undefined || !session.active) {
          return;
        }
        close();
        sampleResponse({ clock, session, request, canCommit }, response, close, true);
      },
      close,
    );
    if (wrappedOptions === undefined || !session.active) {
      return Reflect.apply(originalRequest, receiver, args);
    }

    const source = getRequestSource(wrappedOptions);
    const wrappedArgs = [wrappedOptions, ...args.slice(1)];
    request = clock.beginAutoRequest(session.binding, source);
    if (request === undefined || !session.active) {
      return Reflect.apply(originalRequest, receiver, args);
    }
    try {
      return Reflect.apply(originalRequest, receiver, wrappedArgs);
    } catch (error) {
      close();
      throw error;
    }
  }

  function requireMatchingOptions(
    current: NormalizedServerTimeSyncOptions,
    next: NormalizedServerTimeSyncOptions,
  ): void {
    if (!equalServerTimeSyncOptions(current, next)) {
      throw new TypeError('Conflicting syncByWxRequest options');
    }
  }

  return function syncByWxRequest(options?: ServerTimeSyncOptions): (() => void) | undefined {
    const normalized = normalizeServerTimeSyncOptions(options);
    if (pending !== undefined) {
      requireMatchingOptions(pending.options, normalized);
      return retain(pending);
    }

    const attempt: BindingAttempt = { options: normalized, pendingCount: 0 };
    pending = attempt;
    try {
      const target = readWxGlobal();
      if (target === undefined || restoring.has(target)) {
        return undefined;
      }

      const previous = activeSession;
      if (previous !== undefined && previous.target === target) {
        try {
          if (!holdsRequestProperty(previous) || activeSession !== previous) {
            return undefined;
          }
        } catch {
          return undefined;
        }
        requireMatchingOptions(previous.options, normalized);
        attempt.session = previous;
        previous.refCount += attempt.pendingCount;
        return retain(attempt);
      }

      let descriptor: PropertyDescriptor | undefined;
      let originalRequest: unknown;
      try {
        descriptor = Object.getOwnPropertyDescriptor(target, 'request');
        if (!canSafelyInstallRequestProperty(target, descriptor)) {
          return undefined;
        }
        originalRequest = target['request'];
        if (!sameRequestDescriptor(descriptor, Object.getOwnPropertyDescriptor(target, 'request'))) {
          return undefined;
        }
      } catch {
        return undefined;
      }
      if (!isAnyFn(originalRequest)) {
        return undefined;
      }

      const session: WxRequestWrapSession = {
        active: false,
        refCount: 0,
        target,
        originalDescriptor: descriptor,
        wrappedFn: function (this: unknown, ...args: unknown[]): unknown {
          return invokeRequest(session, originalRequest, this, args);
        },
        binding: clock.createAutoSampleBinding(),
        options: normalized,
      };

      try {
        writeWrappedRequestProperty(session);
        if (readWxGlobal() !== target || !holdsRequestProperty(session)) {
          deactivate(session);
          return undefined;
        }
      } catch {
        deactivate(session);
        return undefined;
      }

      session.active = true;
      session.refCount = attempt.pendingCount;
      activeSession = session;
      attempt.session = session;
      const release = retain(attempt);
      if (previous?.active === true) {
        deactivate(previous);
      }
      return release;
    } finally {
      pending = undefined;
    }
  };
}
