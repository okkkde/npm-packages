import {
  bindCoreClockInternal,
  createCoreClockBundle,
  isRecordLike,
  isSafeNonNegativeInteger,
  normalizeHttpOrigin,
} from '../core/index.js';
import type { AutoSampleBinding, CoreClockInternal, CoreClockOptions, ServerTimeSyncOptions } from '../core/index.js';
import { selectAutomaticResponseCandidate } from '../core/response.js';
import { equalServerTimeSyncOptions, normalizeServerTimeSyncOptions } from '../core/sync-options.js';
import type { NormalizedServerTimeSyncOptions } from '../core/sync-options.js';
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
  readonly options: NormalizedServerTimeSyncOptions;
  readonly sampleBinding: AutoSampleBinding;
  seenResponses: WeakSet<object> | undefined;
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

function resolveAxiosOrigin(response: Record<string, unknown>): string | undefined {
  try {
    const request = response['request'];
    if (isRecordLike(request)) {
      const browserUrl = request['responseURL'];
      const nodeResponse = request['res'];
      const nodeUrl = isRecordLike(nodeResponse) ? nodeResponse['responseUrl'] : undefined;
      const hasBrowserUrl = browserUrl !== undefined && browserUrl !== '';
      if (nodeUrl !== undefined && nodeUrl !== '') {
        const origin = normalizeHttpOrigin(nodeUrl);
        return !hasBrowserUrl || normalizeHttpOrigin(browserUrl) === origin ? origin : undefined;
      }
      if (hasBrowserUrl) return normalizeHttpOrigin(browserUrl);
    }

    const config = response['config'];
    if (!isRecordLike(config)) return undefined;
    const url = config['url'];
    const baseURL = config['baseURL'];
    if (typeof url !== 'string' || /[\u0000-\u0020\u007f\\]/u.test(url)) return undefined;
    if (config['allowAbsoluteUrls'] === false && baseURL) return normalizeHttpOrigin(baseURL);
    if (/^[a-z][a-z\d+.-]*:/i.test(url) || url.startsWith('//')) {
      return normalizeHttpOrigin(url);
    }
    return normalizeHttpOrigin(baseURL);
  } catch {
    return undefined;
  }
}

export function createAxiosBinder(internal: CoreClockInternal): WebServerTimeClock['syncByAxios'] {
  const bindingsByManager = new WeakMap<object, AxiosBinding>();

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
    // 已释放的句柄仍可能持有该绑定，立即断开对去重表的引用。
    binding.seenResponses = undefined;
    binding.refCount = 0;

    if (bindingsByManager.get(binding.manager) === binding) {
      bindingsByManager.delete(binding.manager);
    }

    internal.releaseAutoSampleBinding(binding.sampleBinding);
    binding.unregisterDisposer?.();
    binding.unregisterDisposer = undefined;
    if (shouldAttemptEject && binding.id !== undefined) {
      ejectOwnCallback(binding, binding.id);
    }
  }

  function isCurrent(binding: AxiosBinding): boolean {
    return binding.phase === 'active' && bindingsByManager.get(binding.manager) === binding && !internal.isDisposed();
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

  return function syncByAxios(client: AxiosLike, options?: ServerTimeSyncOptions): () => void {
    const normalizedOptions = normalizeServerTimeSyncOptions(options);
    const manager = extractResponseManager(client);

    if (internal.isDisposed()) {
      return () => {};
    }

    const existing = bindingsByManager.get(manager);
    if (existing !== undefined) {
      if (existing.phase === 'active') verifyBinding(existing);
      // 枚举期间可能重入释放或重新安装，不能再直接复用旧引用。
      if (internal.isDisposed()) {
        return () => {};
      }
      const current = bindingsByManager.get(manager);
      if (current !== undefined) {
        if (!equalServerTimeSyncOptions(current.options, normalizedOptions)) {
          throw new TypeError('Axios response interceptor is already bound with different server time options');
        }
        current.refCount += 1;
        return createHandle(current);
      }
    }

    const canCommit = (): boolean => verifyBinding(binding);
    const fulfilled = <R>(response: R): R => {
      if (
        !isCurrent(binding) ||
        !isRecordLike(response) ||
        binding.seenResponses === undefined ||
        binding.seenResponses.has(response)
      ) {
        return response;
      }
      // 核验宿主和读取参考钟都可能同步重派同一个对象。
      binding.seenResponses.add(response);
      try {
        const observation = internal.observeAutoSample(binding.sampleBinding);
        if (observation === undefined || !canCommit()) return response;
        const candidate = selectAutomaticResponseCandidate({
          readHeaders: () => response['headers'],
          readBody: () => response['data'],
          options: binding.options,
          receivedAtMs: observation.receivedAtMs,
        });
        if ((candidate.kind === 'date' || candidate.kind === 'timestamp') && isCurrent(binding)) {
          observation.commit(candidate, { source: resolveAxiosOrigin(response), canCommit });
        }
      } catch {
        // 校时异常不改变成功响应。
      }
      return response;
    };

    const binding: AxiosBinding = {
      manager,
      fulfilled,
      options: normalizedOptions,
      sampleBinding: internal.createAutoSampleBinding(),
      seenResponses: new WeakSet(),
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

    if (bindingsByManager.get(manager) !== binding || internal.isDisposed()) {
      deactivateBinding(binding, true);
      return () => {};
    }
    binding.phase = 'active';
    binding.unregisterDisposer = internal.registerDisposer(() => {
      deactivateBinding(binding, true);
    });

    return createHandle(binding);
  };
}

export function createWebClockBundle(options?: CoreClockOptions): {
  publicClock: WebServerTimeClock;
  disposableClock: DisposableWebServerTimeClock;
  internal: ReturnType<typeof createCoreClockBundle>['internal'];
} {
  const { publicClock, disposableClock, internal } = createCoreClockBundle(options);
  const syncByAxios = createAxiosBinder(internal);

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
