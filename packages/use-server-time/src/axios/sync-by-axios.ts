import {
  bindCoreClockInternal,
  createCoreClockBundle,
  extractDateHeader,
  getCoreClockInternal,
  isRecordLike,
  isSafeNonNegativeInteger,
} from '../core/index.js';
import type { CoreClockOptions, ServerTimeClock } from '../core/index.js';
import type {
  AxiosLike,
  AxiosResponseInterceptorManagerLike,
  DisposableWebServerTimeClock,
  WebServerTimeClock,
} from './types.js';

type CallbackPresence = 'present' | 'absent' | 'unavailable' | 'error';

interface AxiosBinding {
  readonly manager: AxiosResponseInterceptorManagerLike;
  readonly fulfilled: <R>(response: R) => R;
  id?: number;
  phase: 'installing' | 'active' | 'inactive';
  requiresIdentity: boolean;
  refCount: number;
  unregisterDisposer?: () => void;
}

function isResponseInterceptorManager(value: unknown): value is AxiosResponseInterceptorManagerLike {
  return isRecordLike(value) && typeof value['use'] === 'function' && typeof value['eject'] === 'function';
}

function extractResponseManager(client: unknown): AxiosResponseInterceptorManagerLike {
  if (!isRecordLike(client)) {
    throw new TypeError('Axios client must be an object or function with interceptors.response');
  }
  const interceptors = client['interceptors'];
  if (!isRecordLike(interceptors)) {
    throw new TypeError('Axios client must expose an interceptors object');
  }
  const responseManager = interceptors['response'];
  if (!isResponseInterceptorManager(responseManager)) {
    throw new TypeError('Axios client interceptors.response must expose use() and eject() functions');
  }
  return responseManager;
}

function hasEnumeration(manager: AxiosResponseInterceptorManagerLike): boolean {
  try {
    // 安装时只探测属性，不调用宿主 getter。能力后来消失时不能降级为按编号盲删。
    return Reflect.has(manager, 'forEach');
  } catch {
    return true;
  }
}

function checkCallbackPresence(binding: AxiosBinding, onMatch?: () => void): CallbackPresence {
  const { manager, fulfilled } = binding;
  let found = false;
  let visiting = true;
  try {
    const forEach: unknown = Reflect.get(manager, 'forEach');
    if (typeof forEach !== 'function') {
      return binding.requiresIdentity ? 'error' : 'unavailable';
    }
    binding.requiresIdentity = true;
    const visit = (handler: unknown) => {
      if (!visiting || found) return;
      const matches = handler === fulfilled || (isRecordLike(handler) && handler['fulfilled'] === fulfilled);
      // 读取 fulfilled 也可能重入。先记下命中，再调用外部方法，异常时不重试。
      if (matches && !found) {
        found = true;
        onMatch?.();
      }
    };
    Reflect.apply(forEach, manager, [visit]);
  } catch {
    binding.requiresIdentity = true;
    return 'error';
  } finally {
    visiting = false;
  }
  return found ? 'present' : 'absent';
}

export function extractAxiosResponseHeaders(response: unknown): unknown {
  if (!isRecordLike(response)) {
    return undefined;
  }
  try {
    return response['headers'];
  } catch {
    return undefined;
  }
}

export function syncClockByAxiosResponse(
  clock: ServerTimeClock,
  response: unknown,
  canCommit?: () => boolean,
): boolean {
  const headers = extractAxiosResponseHeaders(response);
  if (headers === undefined) {
    return false;
  }
  try {
    if (canCommit === undefined) {
      return clock.syncByHeaders(headers);
    }
    const internal = getCoreClockInternal(clock);
    if (internal !== undefined) {
      return internal.applyHeaders(headers, { canCommit });
    }
    // 没有关联内部时钟的结构化实现也须先读取完整样本，再复核绑定。
    const parsed = extractDateHeader(headers);
    return parsed.ok && canCommit() && clock.syncByTimestamp(parsed.timestampMs);
  } catch {
    return false;
  }
}

export function createAxiosBinder(clock: ServerTimeClock): (client: AxiosLike) => () => void {
  const bindingsByManager = new WeakMap<object, AxiosBinding>();
  const internal = getCoreClockInternal(clock);

  function ejectOwnCallback(binding: AxiosBinding, id: number): void {
    const { manager } = binding;
    const canRemove = () => {
      const current = bindingsByManager.get(manager);
      return current === undefined || (current.phase === 'active' && current.id !== id);
    };

    // 首轮须完整返回，防止尾部抛错或同步重绑。读取 eject 后再动态核实原回调。
    const presence = checkCallbackPresence(binding);
    if (presence === 'absent' || presence === 'error' || !canRemove()) return;
    try {
      const eject = manager.eject;
      const remove = () => {
        if (canRemove()) Reflect.apply(eject, manager, [id]);
      };
      // 只在同步枚举命中时移除，避免返回前编号被复用。宿主须实时提供当前项。
      const finalPresence = checkCallbackPresence(binding, remove);
      if (presence === 'unavailable' && finalPresence === 'unavailable') remove();
    } catch {
      // 宿主清理失败时旧回调仍已失效，不重试可能被复用的编号。
    }
  }

  function deactivateBinding(binding: AxiosBinding, shouldAttemptEject: boolean): void {
    if (binding.phase === 'inactive') {
      return;
    }
    binding.phase = 'inactive';
    binding.refCount = 0;

    if (bindingsByManager.get(binding.manager) === binding) {
      bindingsByManager.delete(binding.manager);
    }

    binding.unregisterDisposer?.();
    binding.unregisterDisposer = undefined;
    if (shouldAttemptEject && binding.id !== undefined) {
      ejectOwnCallback(binding, binding.id);
    }
  }

  function isCurrent(binding: AxiosBinding): boolean {
    return binding.phase === 'active' && bindingsByManager.get(binding.manager) === binding && !internal?.isDisposed();
  }

  function verifyBinding(binding: AxiosBinding): boolean {
    if (!isCurrent(binding)) {
      return false;
    }
    if (checkCallbackPresence(binding) === 'absent') {
      deactivateBinding(binding, false);
      return false;
    }
    return isCurrent(binding);
  }

  function createHandle(binding: AxiosBinding): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      if (binding.phase === 'inactive') {
        return;
      }
      binding.refCount -= 1;
      if (binding.refCount <= 0) {
        deactivateBinding(binding, true);
      }
    };
  }

  return function syncByAxios(client: AxiosLike): () => void {
    const manager = extractResponseManager(client);

    if (internal !== undefined && internal.isDisposed()) {
      return () => {};
    }

    const existing = bindingsByManager.get(manager);
    if (existing !== undefined) {
      if (existing.phase === 'active') verifyBinding(existing);
      // 枚举期间可能重入释放或重新安装，不能再直接复用旧引用。
      if (internal?.isDisposed()) {
        return () => {};
      }
      const current = bindingsByManager.get(manager);
      if (current !== undefined) {
        current.refCount += 1;
        return createHandle(current);
      }
    }

    const canCommit = (): boolean => verifyBinding(binding);
    const fulfilled = <R>(response: R): R => {
      if (canCommit()) {
        syncClockByAxiosResponse(clock, response, canCommit);
      }
      return response;
    };

    const binding: AxiosBinding = {
      manager,
      fulfilled,
      phase: 'installing',
      requiresIdentity: false,
      refCount: 1,
    };
    // 预留外层句柄。use 同步复绑只增加引用，安装中的回调仅原样返回。
    bindingsByManager.set(manager, binding);
    try {
      binding.requiresIdentity = hasEnumeration(manager);
      const registeredId: unknown = manager.use(fulfilled);
      if (!isSafeNonNegativeInteger(registeredId)) {
        throw new TypeError('Axios interceptors.response.use() must return a non-negative safe integer id');
      }
      binding.id = registeredId;
      binding.requiresIdentity ||= hasEnumeration(manager);
    } catch (error) {
      deactivateBinding(binding, false);
      throw error;
    }

    if (bindingsByManager.get(manager) !== binding || internal?.isDisposed()) {
      deactivateBinding(binding, true);
      return () => {};
    }
    binding.phase = 'active';
    if (internal !== undefined) {
      binding.unregisterDisposer = internal.registerDisposer(() => {
        deactivateBinding(binding, true);
      });
    }

    return createHandle(binding);
  };
}

export function createWebClockBundle(options?: CoreClockOptions): {
  publicClock: WebServerTimeClock;
  disposableClock: DisposableWebServerTimeClock;
  internal: ReturnType<typeof createCoreClockBundle>['internal'];
} {
  const { publicClock, disposableClock, internal } = createCoreClockBundle(options);
  const syncByAxios = createAxiosBinder(publicClock);

  const webPublicClock: WebServerTimeClock = {
    now: publicClock.now,
    getSnapshot: publicClock.getSnapshot,
    subscribe: publicClock.subscribe,
    syncByTimestamp: publicClock.syncByTimestamp,
    syncByHeaders: publicClock.syncByHeaders,
    syncByAxios,
  };

  const webDisposableClock: DisposableWebServerTimeClock = {
    now: disposableClock.now,
    getSnapshot: disposableClock.getSnapshot,
    subscribe: disposableClock.subscribe,
    syncByTimestamp: disposableClock.syncByTimestamp,
    syncByHeaders: disposableClock.syncByHeaders,
    syncByAxios,
    dispose: disposableClock.dispose,
  };

  bindCoreClockInternal(webPublicClock, internal);
  bindCoreClockInternal(webDisposableClock, internal);

  return {
    publicClock: webPublicClock,
    disposableClock: webDisposableClock,
    internal,
  };
}

export function createWebServerTime(options?: CoreClockOptions): DisposableWebServerTimeClock {
  return createWebClockBundle(options).disposableClock;
}
