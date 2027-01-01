// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createApp, defineComponent, effectScope, h, nextTick } from 'vue';
import type { ServerTimeSyncOptions as RootSyncOptions } from '../../../packages/use-server-time/src/index.js';
import type { ServerTimeSyncOptions as ReactSyncOptions } from '../../../packages/use-server-time/src/react.js';
import type {
  ServerTimeSyncOptions as VueSyncOptions,
  UseServerTimeReturn,
} from '../../../packages/use-server-time/src/vue.js';
import { bindJsdomStorage } from '../browser/jsdom-storage.js';

type CoreModule = typeof import('../../../packages/use-server-time/src/core/index.js');
type RootModule = typeof import('../../../packages/use-server-time/src/index.js');
type VueModule = typeof import('../../../packages/use-server-time/src/vue.js');
type ReactModule = typeof import('../../../packages/use-server-time/src/react.js');

async function loadFreshEntries(): Promise<{
  coreMod: CoreModule;
  rootMod: RootModule;
  vueMod: VueModule;
  reactMod: ReactModule;
}> {
  vi.resetModules();
  const [coreMod, rootMod, vueMod, reactMod] = await Promise.all([
    import('../../../packages/use-server-time/src/core/index.js'),
    import('../../../packages/use-server-time/src/index.js'),
    import('../../../packages/use-server-time/src/vue.js'),
    import('../../../packages/use-server-time/src/react.js'),
  ]);
  return { coreMod, rootMod, vueMod, reactMod };
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

describe('Vue 3 根入口与 /vue 子入口验证（task 3.3）', () => {
  const BASE_TIME = Date.parse('2026-10-14T00:00:00.000Z');
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    bindJsdomStorage();
    sessionStorage.clear();
    localStorage.clear();
    vi.stubGlobal('performance', {
      timeOrigin: BASE_TIME,
      now: () => Date.now() - BASE_TIME,
      getEntriesByType: () => [],
    });
    fetchMock = vi.fn().mockRejectedValue(new Error('模拟校时失败'));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('根入口与 /vue 等价且与 /react 共享默认 serverTime 实例，导入无副作用', async () => {
    const addDocSpy = vi.spyOn(document, 'addEventListener');
    const getStorageSpy = vi.spyOn(Storage.prototype, 'getItem');

    const { rootMod, vueMod, reactMod } = await loadFreshEntries();

    const publicNames = ['serverTime', 'useServerTime'];
    for (const entry of [rootMod, vueMod, reactMod]) {
      expect(Object.keys(entry).sort()).toEqual(publicNames);
      expect('createServerTime' in entry).toBe(false);
      expect('dispose' in entry.serverTime).toBe(false);
    }
    expect(rootMod.serverTime).toBe(vueMod.serverTime);
    expect(rootMod.serverTime).toBe(reactMod.serverTime);
    expect(rootMod.useServerTime).toBe(vueMod.useServerTime);
    expectTypeOf<keyof RootModule>().toEqualTypeOf<keyof VueModule>();
    expectTypeOf<keyof RootModule>().toEqualTypeOf<'serverTime' | 'useServerTime'>();
    expectTypeOf<keyof UseServerTimeReturn>().toEqualTypeOf<'time' | 'isRelativeAccurate' | 'stop'>();
    expectTypeOf<RootSyncOptions>().toEqualTypeOf<VueSyncOptions>();
    expectTypeOf<RootSyncOptions>().toEqualTypeOf<ReactSyncOptions>();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(addDocSpy).not.toHaveBeenCalled();
    expect(getStorageSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    addDocSpy.mockRestore();
    getStorageSpy.mockRestore();
  });

  it('仅取 stop 和客户端安全手动传头不激活平台，首取 time/isRelativeAccurate 才激活', async () => {
    const { coreMod, rootMod } = await loadFreshEntries();
    const internal = coreMod.getCoreClockInternal(rootMod.serverTime);
    expect(internal).toBeDefined();

    const state = rootMod.useServerTime();
    const { stop } = state;
    expect('syncByAxiosResponse' in state).toBe(false);
    await flushMicrotasks();

    expect(internal?.getSubscriberCount()).toBe(0);
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const passResponse = <R extends { readonly headers: unknown }>(response: R): R => {
      try {
        rootMod.serverTime.syncByHeaders(response.headers);
      } catch {
        // 读取失败不影响业务响应。
      }
      return response;
    };
    const unreadableResponse = {
      get headers(): unknown {
        throw new Error('取头失败');
      },
    };
    const initial = rootMod.serverTime.getSnapshot();
    expect(passResponse(unreadableResponse)).toBe(unreadableResponse);
    expect(rootMod.serverTime.getSnapshot()).toBe(initial);
    const response = {
      headers: { date: new Date(BASE_TIME + 30_000).toUTCString() },
    };
    expect(passResponse(response)).toBe(response);
    await flushMicrotasks();
    expect(rootMod.serverTime.now()).toBe(BASE_TIME + 30_000);
    expect(rootMod.serverTime.getSnapshot().isRelativeAccurate).toBe(true);
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    stop();

    const next = rootMod.useServerTime();
    const { time, isRelativeAccurate } = next;
    await flushMicrotasks();

    expect(internal?.getSubscriberCount()).toBe(1);
    expect(internal?.hasActiveTimer()).toBe(true);
    expect(time.value).toBe(BASE_TIME + 30_000);
    expect(isRelativeAccurate.value).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    next.stop();
    expect(internal?.getSubscriberCount()).toBe(0);
    expect(internal?.hasActiveTimer()).toBe(false);
  });

  it('已校准核心订阅运行 900ms 后 Vue 首读立即追时且跳过初始 HEAD', async () => {
    const { vueMod } = await loadFreshEntries();
    const clock = vueMod.serverTime;
    expect(clock.syncByTimestamp(BASE_TIME + 30_000)).toBe(true);
    const unsubscribe = clock.subscribe(() => {});
    vi.advanceTimersByTime(900);
    expect(clock.getSnapshot().time).toBe(BASE_TIME + 30_000);
    const state = vueMod.useServerTime();
    expect(state.time.value).toBe(BASE_TIME + 30_900);
    expect(state.isRelativeAccurate.value).toBe(true);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(100);
    expect(state.time.value).toBe(BASE_TIME + 31_000);
    state.stop();
    expect(vi.getTimerCount()).toBe(1);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['storageNew', 'storageRestart'])(
    'S13：%s 在 HEAD 写会话偏移时主动校准，Vue 与最后通知保持新值',
    async (mode) => {
      const { vueMod } = await loadFreshEntries();
      const clock = vueMod.serverTime;
      const seen: number[] = [];
      const writes: number[] = [];
      const observers = new Set<object>();
      const workers = new Set<unknown>();
      vi.stubGlobal(
        'PerformanceObserver',
        class {
          observe() {
            observers.add(this);
          }
          disconnect() {
            observers.delete(this);
          }
        },
      );
      vi.stubGlobal('navigator', {
        serviceWorker: {
          addEventListener: (_type: string, listener: unknown) => workers.add(listener),
          removeEventListener: (_type: string, listener: unknown) => workers.delete(listener),
        },
      });
      const add = vi.spyOn(document, 'addEventListener');
      const remove = vi.spyOn(document, 'removeEventListener');
      const resources = () => {
        const visible = new Set(add.mock.calls.filter(([name]) => name === 'visibilitychange').map(([, fn]) => fn));
        for (const [name, fn] of remove.mock.calls) {
          if (name === 'visibilitychange') visible.delete(fn);
        }
        return [vi.getTimerCount(), visible.size, workers.size, observers.size];
      };
      const storage = window.sessionStorage;
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation((_key, value) => {
        writes.push(Number(value));
      });
      const access = vi.spyOn(window, 'sessionStorage', 'get').mockReturnValue(storage);
      fetchMock.mockResolvedValueOnce({ headers: { Date: new Date(BASE_TIME + 5000).toUTCString() } });
      const off = clock.subscribe(() => seen.push(clock.getSnapshot().time - BASE_TIME));
      let state = vueMod.useServerTime();
      const calibrate = vi.fn(() => {
        if (mode === 'storageRestart') {
          state.stop();
          state = vueMod.useServerTime();
          void state.time.value;
        }
        return clock.syncByTimestamp(BASE_TIME + 9000);
      });
      try {
        expect(state.time.value).toBe(BASE_TIME);
        access.mockImplementationOnce(() => {
          calibrate();
          return storage;
        });
        await flushMicrotasks();
        expect(calibrate).toHaveReturnedWith(true);
        expect(fetchMock).toHaveBeenCalledTimes(mode === 'storageRestart' ? 2 : 1);
        expect(fetchMock).toHaveBeenCalledWith(
          expect.stringContaining('favicon.ico?'),
          expect.objectContaining({ method: 'HEAD' }),
        );
        expect({
          now: clock.now() - BASE_TIME,
          snapshot: clock.getSnapshot().time - BASE_TIME,
          vue: state.time.value - BASE_TIME,
          seen,
          writes,
          resources: resources(),
        }).toEqual({
          now: 9000,
          snapshot: 9000,
          vue: 9000,
          seen: [5000, 9000],
          writes: [9000],
          resources: [1, 1, 1, 1],
        });
        expect(state.isRelativeAccurate.value).toBe(true);
        expect(clock.getSnapshot().isRelativeAccurate).toBe(true);
      } finally {
        state.stop();
        const remaining = resources();
        off();
        const end = resources();
        access.mockRestore();
        setItem.mockRestore();
        add.mockRestore();
        remove.mockRestore();
        expect(remaining).toEqual([1, 0, 0, 0]);
        expect(end).toEqual([0, 0, 0, 0]);
      }
    },
  );

  it('D4：Vue 预校准仅免除首次 HEAD，退出后再首读立即追时并补校一次', async () => {
    const { vueMod } = await loadFreshEntries();
    expect(vueMod.serverTime.syncByTimestamp(BASE_TIME + 30_000)).toBe(true);
    const first = vueMod.useServerTime();
    expect(first.time.value).toBe(BASE_TIME + 30_000);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    first.stop();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(900);
    const second = vueMod.useServerTime();
    expect(second.time.value).toBe(BASE_TIME + 30_900);
    expect(second.isRelativeAccurate.value).toBe(true);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('favicon.ico?'),
      expect.objectContaining({ method: 'HEAD' }),
    );
    expect(vi.getTimerCount()).toBe(1);
    second.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D4：Vue 首订时单调时钟倒退使预校准失效，降级后立即补校且不写坏缓存', async () => {
    let tick = 100;
    vi.stubGlobal('performance', { timeOrigin: BASE_TIME, now: () => tick });
    const { vueMod } = await loadFreshEntries();
    expect(vueMod.serverTime.syncByTimestamp(BASE_TIME + 30_000)).toBe(true);
    tick = 1;
    const state = vueMod.useServerTime();
    expect(state.time.value).toBe(BASE_TIME);
    expect(state.isRelativeAccurate.value).toBe(false);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem('useServerTime.clockOffset')).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(state.time.value).toBe(BASE_TIME + 1000);
    expect(state.isRelativeAccurate.value).toBe(false);
    state.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('首次 Web 追时的核心回调重入 Vue stop 时不残留订阅或平台资源', async () => {
    const { coreMod, vueMod } = await loadFreshEntries();
    const { defaultBrowserPlatform } = await import('../../../packages/use-server-time/src/web/shared.js');
    const internal = coreMod.getCoreClockInternal(vueMod.serverTime);
    const state = vueMod.useServerTime();
    const stop = vi.fn(state.stop);
    const unsubscribe = vueMod.serverTime.subscribe(stop);
    vi.advanceTimersByTime(900);
    void state.time;
    expect(stop).toHaveBeenCalledTimes(1);
    expect(defaultBrowserPlatform.getConsumerCount()).toBe(0);
    expect(defaultBrowserPlatform.isActive()).toBe(false);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    void state.isRelativeAccurate;
    expect(internal?.getSubscriberCount()).toBe(1);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('销毁作用域或调用 stop 后不可重新激活，组件模板正常渲染并随卸载释放', async () => {
    const { coreMod, vueMod } = await loadFreshEntries();
    const internal = coreMod.getCoreClockInternal(vueMod.serverTime);

    // 1. 组件外调用 stop 后再访问 time 不得重新激活
    const externalState = vueMod.useServerTime();
    externalState.stop();
    const deadTime = externalState.time;
    const deadAccurate = externalState.isRelativeAccurate;
    await flushMicrotasks();
    expect(deadTime.value).toBe(0);
    expect(deadAccurate.value).toBe(false);
    expect(internal?.getSubscriberCount()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. effectScope 销毁后不可重新激活
    const scope = effectScope();
    const scopedState = scope.run(() => vueMod.useServerTime());
    expect(scopedState).toBeDefined();
    if (scopedState !== undefined) {
      expect(scopedState.time.value).toBeGreaterThan(0);
      expect(internal?.getSubscriberCount()).toBe(1);
      scope.stop();
      expect(internal?.getSubscriberCount()).toBe(0);
      expect(internal?.hasActiveTimer()).toBe(false);
      // 销毁后再次访问属性不重新激活
      void scopedState.isRelativeAccurate.value;
      expect(internal?.getSubscriberCount()).toBe(0);
    }

    // 3. 真实 Vue 3 组件模板渲染、响应更新与卸载清理
    const container = document.createElement('div');
    document.body.appendChild(container);
    const ClockView = defineComponent({
      setup() {
        const { time, isRelativeAccurate } = vueMod.useServerTime();
        return () => h('div', { id: 'clock-out' }, `${time.value}:${String(isRelativeAccurate.value)}`);
      },
    });

    const app = createApp(ClockView);
    app.mount(container);
    await nextTick();
    await flushMicrotasks();

    expect(internal?.getSubscriberCount()).toBe(1);
    expect(container.textContent).toBe(`${BASE_TIME}:false`);

    vueMod.serverTime.syncByTimestamp(BASE_TIME + 45_000);
    await nextTick();
    expect(container.textContent).toBe(`${BASE_TIME + 45_000}:true`);

    app.unmount();
    expect(internal?.getSubscriberCount()).toBe(0);
    expect(internal?.hasActiveTimer()).toBe(false);
  });

  it('缺少 window 或缺少 document 任一时直接返回独立静态引用与无副作用方法', async () => {
    const { coreMod, vueMod } = await loadFreshEntries();
    const internal = coreMod.getCoreClockInternal(vueMod.serverTime);

    const originalDocument = globalThis.document;
    vi.stubGlobal('document', undefined);
    try {
      const a = vueMod.useServerTime();
      const b = vueMod.useServerTime();
      expect(a.time).not.toBe(b.time);
      expect(a.isRelativeAccurate).not.toBe(b.isRelativeAccurate);
      expect(a.time.value).toBe(0);
      expect(a.isRelativeAccurate.value).toBe(false);
      expect(Object.keys(a).sort()).toEqual(['isRelativeAccurate', 'stop', 'time']);
      a.stop();
      expect(internal?.hasLiveCalibration()).toBe(false);
      expect(internal?.getSubscriberCount()).toBe(0);
    } finally {
      vi.stubGlobal('document', originalDocument);
    }

    const originalWindow = globalThis.window;
    vi.stubGlobal('window', undefined);
    try {
      const c = vueMod.useServerTime();
      expect(c.time.value).toBe(0);
      expect(c.isRelativeAccurate.value).toBe(false);
      expect(Object.keys(c).sort()).toEqual(['isRelativeAccurate', 'stop', 'time']);
      expect(internal?.getSubscriberCount()).toBe(0);
    } finally {
      vi.stubGlobal('window', originalWindow);
    }
  });
});
