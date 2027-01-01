import * as vueRuntime from 'vue';
import { getCurrentInstance, onUnmounted, ref } from 'vue';
import type { Ref } from 'vue';
import { defaultBrowserPlatform, isBrowserRuntime, serverTime, syncByAxiosResponse } from '../web/shared.js';

export interface UseServerTimeReturn {
  readonly time: Ref<number>;
  readonly isRelativeAccurate: Ref<boolean>;
  readonly syncByAxiosResponse: (response: unknown) => void;
  readonly stop: () => void;
}

interface VueScopeApi {
  readonly getCurrentScope?: () => unknown;
  readonly onScopeDispose?: (fn: () => void) => void;
}

function registerVueCleanup(cleanup: () => void): void {
  const scopeApi: VueScopeApi = vueRuntime;
  if (typeof scopeApi.getCurrentScope === 'function' && typeof scopeApi.onScopeDispose === 'function') {
    const currentScope = scopeApi.getCurrentScope();
    if (currentScope !== undefined && currentScope !== null) {
      scopeApi.onScopeDispose(cleanup);
      return;
    }
  }

  if (getCurrentInstance() !== null) {
    onUnmounted(cleanup);
  }
}

export function useServerTime(): UseServerTimeReturn {
  if (!isBrowserRuntime()) {
    const staticTime = ref(0);
    const staticAccurate = ref(false);
    return {
      time: staticTime,
      isRelativeAccurate: staticAccurate,
      syncByAxiosResponse: () => {},
      stop: () => {},
    };
  }

  const timeRef = ref(0);
  const accurateRef = ref(false);
  let activated = false;
  let stopped = false;
  let releasePlatform: (() => void) | undefined = undefined;
  let unsubscribeClock: (() => void) | undefined = undefined;

  const syncRefsFromSnapshot = (): void => {
    const snapshot = serverTime.getSnapshot();
    if (timeRef.value !== snapshot.time) {
      timeRef.value = snapshot.time;
    }
    if (accurateRef.value !== snapshot.isRelativeAccurate) {
      accurateRef.value = snapshot.isRelativeAccurate;
    }
  };

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    const unsub = unsubscribeClock;
    unsubscribeClock = undefined;
    if (unsub !== undefined) {
      unsub();
    }
    const release = releasePlatform;
    releasePlatform = undefined;
    if (release !== undefined) {
      release();
    }
  };

  const activateIfNeeded = (): void => {
    if (activated || stopped) {
      return;
    }
    activated = true;
    try {
      const release = defaultBrowserPlatform.acquire();
      // 首次追时可能同步通知已有订阅者，并在 acquire 返回前调用 stop。
      if (stopped) {
        release();
        return;
      }
      releasePlatform = release;
      unsubscribeClock = serverTime.subscribe(syncRefsFromSnapshot);
      syncRefsFromSnapshot();
    } catch (error) {
      stop();
      throw error;
    }
  };

  registerVueCleanup(stop);

  return {
    get time(): Ref<number> {
      activateIfNeeded();
      return timeRef;
    },
    get isRelativeAccurate(): Ref<boolean> {
      activateIfNeeded();
      return accurateRef;
    },
    syncByAxiosResponse,
    stop,
  };
}
