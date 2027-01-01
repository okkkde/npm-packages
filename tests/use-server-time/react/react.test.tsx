// @vitest-environment jsdom
import { StrictMode, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerTimeSnapshot } from '../../../packages/use-server-time/src/react.js';
import { bindJsdomStorage } from '../browser/jsdom-storage.js';

type CoreModule = typeof import('../../../packages/use-server-time/src/core/index.js');
type RootModule = typeof import('../../../packages/use-server-time/src/index.js');
type ReactModule = typeof import('../../../packages/use-server-time/src/react.js');

async function loadFreshModules(): Promise<{
  coreMod: CoreModule;
  rootMod: RootModule;
  reactMod: ReactModule;
}> {
  vi.resetModules();
  const [coreMod, rootMod, reactMod] = await Promise.all([
    import('../../../packages/use-server-time/src/core/index.js'),
    import('../../../packages/use-server-time/src/index.js'),
    import('../../../packages/use-server-time/src/react.js'),
  ]);
  return { coreMod, rootMod, reactMod };
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

describe('React 19 /react 入口生命周期与严格模式验证（task 3.4）', () => {
  const BASE_TIME = Date.parse('2026-10-14T00:00:00.000Z');
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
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

  it('仅公开 serverTime/useServerTime，与根入口共享默认实例且导入无副作用', async () => {
    const { rootMod, reactMod } = await loadFreshModules();

    expect(Object.keys(reactMod).sort()).toEqual(['serverTime', 'useServerTime']);
    expect('createServerTime' in reactMod).toBe(false);
    expect('dispose' in reactMod.serverTime).toBe(false);
    expect(reactMod.serverTime).toBe(rootMod.serverTime);
    expect('syncByAxiosResponse' in reactMod).toBe(false);
    expect(typeof reactMod.useServerTime).toBe('function');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('StrictMode 双挂载恢复正常、合并微任务请求、引用稳定且卸载后完全释放', async () => {
    const { coreMod, reactMod } = await loadFreshModules();
    const internal = coreMod.getCoreClockInternal(reactMod.serverTime);
    const renderedSnapshots: ServerTimeSnapshot[] = [];
    let renderCount = 0;

    function ClockView() {
      renderCount += 1;
      const snap = reactMod.useServerTime();
      renderedSnapshots.push(snap);
      return createElement('div', { id: 'react-clock' }, `${snap.time}:${String(snap.isRelativeAccurate)}`);
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(ClockView)));
      await flushMicrotasks();
    });

    // StrictMode 双挂载后最终只保留 1 份订阅、1 个定时器、1 次初始 HEAD
    expect(internal?.getSubscriberCount()).toBe(1);
    expect(internal?.hasActiveTimer()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe(`${BASE_TIME}:false`);

    // 同一时间校准（值与状态未变，仅首次从 false->true 变一次，随后同值不触发多余渲染）
    const rendersBeforeFirstSync = renderCount;
    await act(async () => {
      reactMod.serverTime.syncByTimestamp(BASE_TIME + 20_000);
    });
    expect(container.textContent).toBe(`${BASE_TIME + 20_000}:true`);
    const snapshotAfterFirstSync = renderedSnapshots.at(-1);
    const rendersAfterFirstSync = renderCount;
    expect(rendersAfterFirstSync).toBeGreaterThan(rendersBeforeFirstSync);

    // 重复以相同毫秒值校准（快照内容未变）：引用保持相等，不引起多余渲染
    await act(async () => {
      reactMod.serverTime.syncByTimestamp(BASE_TIME + 20_000);
    });
    expect(renderCount).toBe(rendersAfterFirstSync);
    expect(reactMod.serverTime.getSnapshot()).toBe(snapshotAfterFirstSync);

    await act(async () => {
      root.unmount();
    });
    expect(internal?.getSubscriberCount()).toBe(0);
    expect(internal?.hasActiveTimer()).toBe(false);
  });

  it('已校准核心订阅运行 900ms 后 React 首次提交立即追时且跳过初始 HEAD', async () => {
    const { reactMod } = await loadFreshModules();
    const clock = reactMod.serverTime;
    expect(clock.syncByTimestamp(BASE_TIME + 30_000)).toBe(true);
    const unsubscribe = clock.subscribe(() => {});
    vi.advanceTimersByTime(900);
    expect(clock.getSnapshot().time).toBe(BASE_TIME + 30_000);

    function ClockView() {
      const snap = reactMod.useServerTime();
      return createElement('span', null, `${snap.time}:${String(snap.isRelativeAccurate)}`);
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(ClockView));
      });
      expect(container.textContent).toBe(`${BASE_TIME + 30_900}:true`);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      expect(container.textContent).toBe(`${BASE_TIME + 31_000}:true`);
    } finally {
      await act(async () => {
        root.unmount();
      });
      expect(vi.getTimerCount()).toBe(1);
      unsubscribe();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D4：StrictMode 同步重挂合并为一次激活，预校准不阻止真正卸载后的补校', async () => {
    const { coreMod, reactMod } = await loadFreshModules();
    const internal = coreMod.getCoreClockInternal(reactMod.serverTime);
    expect(reactMod.serverTime.syncByTimestamp(BASE_TIME + 30_000)).toBe(true);

    function ClockView() {
      const snap = reactMod.useServerTime();
      return createElement('span', null, `${snap.time}:${String(snap.isRelativeAccurate)}`);
    }

    for (const activation of [0, 1]) {
      const container = document.createElement('div');
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(createElement(StrictMode, null, createElement(ClockView)));
        });
        expect(container.textContent).toBe(`${BASE_TIME + 30_000 + activation * 900}:true`);
        expect(internal?.getSubscriberCount()).toBe(1);
        expect(vi.getTimerCount()).toBe(1);
        expect(fetchMock).toHaveBeenCalledTimes(activation);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
      expect(internal?.getSubscriberCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(900);
    }
  });

  it('首订补检渲染至提交间快照变化（含会话缓存水合）', async () => {
    // 会话缓存存在 60s 偏移：render 阶段尚未激活平台读取未水合快照，commit 阶段 subscribe 激活平台并水合缓存
    sessionStorage.setItem('useServerTime.clockOffset', '60000');
    const { reactMod } = await loadFreshModules();

    function ClockView() {
      const snap = reactMod.useServerTime();
      return createElement('span', null, `${snap.time}:${String(snap.isRelativeAccurate)}`);
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(ClockView));
      await flushMicrotasks();
    });

    expect(container.textContent).toBe(`${BASE_TIME + 60_000}:false`);

    await act(async () => {
      root.unmount();
    });
  });

  it('混合核心订阅与 React 订阅：React 卸载后平台监听归零而核心计时保持，核心退订后计时归零', async () => {
    const { coreMod, reactMod } = await loadFreshModules();
    const internal = coreMod.getCoreClockInternal(reactMod.serverTime);

    let docVisibilityListeners = 0;
    const origAdd = document.addEventListener.bind(document);
    const origRemove = document.removeEventListener.bind(document);
    const addSpy = vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'visibilitychange') {
        docVisibilityListeners += 1;
      }
      origAdd(type, listener, options);
    });
    const removeSpy = vi.spyOn(document, 'removeEventListener').mockImplementation((type, listener, options) => {
      if (type === 'visibilitychange') {
        docVisibilityListeners -= 1;
      }
      origRemove(type, listener, options);
    });

    try {
      // 先添加纯核心订阅：不注册平台监听，启动核心计时器
      const unsubCore = reactMod.serverTime.subscribe(() => {});
      expect(docVisibilityListeners).toBe(0);
      expect(internal?.getSubscriberCount()).toBe(1);
      expect(internal?.hasActiveTimer()).toBe(true);

      function ClockView() {
        const snap = reactMod.useServerTime();
        return createElement('div', null, String(snap.time));
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(createElement(ClockView));
        await flushMicrotasks();
      });

      expect(docVisibilityListeners).toBe(1);
      expect(internal?.getSubscriberCount()).toBe(2);

      // 卸载 React 组件：平台监听归零，但核心订阅与计时器仍保持活跃
      await act(async () => {
        root.unmount();
      });
      expect(docVisibilityListeners).toBe(0);
      expect(internal?.getSubscriberCount()).toBe(1);
      expect(internal?.hasActiveTimer()).toBe(true);

      // 最后退订核心订阅：计时器归零
      unsubCore();
      expect(internal?.getSubscriberCount()).toBe(0);
      expect(internal?.hasActiveTimer()).toBe(false);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});
