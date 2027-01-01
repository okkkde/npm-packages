import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMiniProgramEnv } from './mock-miniprogram.js';
import type { MockListener, MockMiniProgramEnv, MockPageInstance } from './mock-miniprogram.js';

const initialTime = Date.UTC(2026, 0, 1);
const listenerPairs = [
  { on: 'onBeforeAppRoute', off: 'offBeforeAppRoute' },
  { on: 'onAppRoute', off: 'offAppRoute' },
  { on: 'onBeforePageUnload', off: 'offBeforePageUnload' },
  { on: 'onAppShow', off: 'offAppShow' },
  { on: 'onAppHide', off: 'offAppHide' },
];

function readRegistrar(wx: Record<string, unknown>, name: string): (listener: MockListener) => void {
  const registrar = wx[name];
  if (typeof registrar !== 'function') {
    throw new Error(`Missing mock registrar ${name}`);
  }
  return (listener) => {
    Reflect.apply(registrar, wx, [listener]);
  };
}

function requireBinding(release: (() => void) | undefined): () => void {
  if (release === undefined) {
    throw new Error('Expected successful bindPages()');
  }
  return release;
}

function getListenerCounts(env: MockMiniProgramEnv): number[] {
  return listenerPairs.map(({ on }) => env.getListenerCount(on));
}

describe('微信页面激活重入与监听回滚（4.3–4.6）', () => {
  let env: MockMiniProgramEnv;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(initialTime);
    env = installMiniProgramEnv({ sdkVersion: '3.19.0' });
    vi.resetModules();
  });

  afterEach(() => {
    env.restore();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('D2 首次路由追时通知中释放最后一份全局绑定，页面零写入且资源归零', async () => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const release = requireBinding(serverTime.bindPages());
    const notify = vi.fn(release);
    const stop = serverTime.subscribe(notify);
    const page = env.createPage();

    vi.advanceTimersByTime(900);
    env.launchTo(page);
    stop();
    expect(notify).toHaveBeenCalledTimes(1);
    expect.soft(page.setDataCalls).toEqual([]);
    expect.soft(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect.soft(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(2_000);
    expect(page.setDataCalls).toEqual([]);
  });

  it('D2 追时通知中仅释放两份全局绑定中的一份，页面仍首写并续走', async () => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const releaseFirst = requireBinding(serverTime.bindPages());
    const releaseLast = requireBinding(serverTime.bindPages());
    const stop = serverTime.subscribe(releaseFirst);
    const page = env.createPage();

    vi.advanceTimersByTime(900);
    env.launchTo(page);
    stop();
    expect(page.setDataCalls).toEqual([{ time: initialTime + 900, isRelativeAccurate: false }]);
    expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_100);
    expect(page.setDataCalls).toHaveLength(3);
    releaseLast();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D2 追时通知中末退再绑定，旧路由不激活新会话，新路由仅写一份', async () => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const release = requireBinding(serverTime.bindPages());
    let newBinding: (() => void) | undefined;
    const stop = serverTime.subscribe(() => {
      release();
      newBinding = serverTime.bindPages();
    });
    const page = env.createPage();

    vi.advanceTimersByTime(900);
    env.launchTo(page);
    stop();
    const releaseNew = requireBinding(newBinding);
    expect.soft(page.setDataCalls).toEqual([]);
    expect.soft(vi.getTimerCount()).toBe(0);
    expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
    env.emitListener('onAppRoute');
    expect(page.setDataCalls).toEqual([{ time: initialTime + 900, isRelativeAccurate: false }]);
    release();
    expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
    releaseNew();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D2 首次路由追时通知中进后台，恢复前零写零表，恢复后首写', async () => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const release = requireBinding(serverTime.bindPages());
    const stop = serverTime.subscribe(env.enterBackground);
    const page = env.createPage();

    vi.advanceTimersByTime(900);
    env.launchTo(page);
    stop();
    expect.soft(page.setDataCalls).toEqual([]);
    expect.soft(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect.soft(page.setDataCalls).toEqual([]);
    env.enterForeground();
    expect(page.setDataCalls).toEqual([{ time: initialTime + 1_900, isRelativeAccurate: false }]);
    release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D2 首次路由追时通知中跳到新栈顶，只写新页且其隐藏时停表', async () => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const release = requireBinding(serverTime.bindPages());
    const previous = env.createPage();
    const next = env.createPage();
    const stop = serverTime.subscribe(() => env.navigateTo(next));

    vi.advanceTimersByTime(900);
    env.launchTo(previous);
    stop();
    expect.soft(previous.setDataCalls).toEqual([]);
    expect(next.setDataCalls).toEqual([{ time: initialTime + 900, isRelativeAccurate: false }]);
    env.enterBackground();
    expect.soft(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(2_000);
    expect.soft(previous.setDataCalls).toEqual([]);
    expect(next.setDataCalls).toHaveLength(1);
    release();
  });

  it('D2 AppShow 追时通知中再次进后台，较早的恢复事件不重新激活栈顶', async () => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const release = requireBinding(serverTime.bindPages());
    const top = env.createPage();
    env.launchTo(top);
    env.enterBackground();
    const behavior = env.createPage({ behaviors: [serverTimeBehavior] });
    behavior.triggerShow();
    const stop = serverTime.subscribe(env.enterBackground);

    vi.advanceTimersByTime(900);
    env.emitListener('onAppShow');
    stop();
    expect.soft(top.setDataCalls).toEqual([{ time: initialTime, isRelativeAccurate: false }]);
    expect(behavior.setDataCalls).toHaveLength(2);
    behavior.triggerHide();
    expect.soft(vi.getTimerCount()).toBe(0);
    env.enterForeground();
    expect(top.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 900, isRelativeAccurate: false },
    ]);
    release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D2 Behavior 首显追时通知中隐藏，保留重新显示的资格并清理本次订阅', async () => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const stop = serverTime.subscribe(page.triggerHide);

    vi.advanceTimersByTime(900);
    page.triggerShow();
    stop();
    expect.soft(page.setDataCalls).toEqual([]);
    expect.soft(vi.getTimerCount()).toBe(0);
    expect.soft(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    vi.advanceTimersByTime(1_000);
    page.triggerShow();
    expect(page.setDataCalls).toEqual([{ time: initialTime + 1_900, isRelativeAccurate: false }]);
    page.triggerHide();
    expect(vi.getTimerCount()).toBe(0);
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
  });

  it('D2 Behavior 首显追时通知中 detached，旧实例永久零写零表', async () => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const stop = serverTime.subscribe(page.triggerUnload);

    vi.advanceTimersByTime(900);
    page.triggerShow();
    stop();
    expect.soft(page.setDataCalls).toEqual([]);
    expect.soft(vi.getTimerCount()).toBe(0);
    expect.soft(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    vi.advanceTimersByTime(1_000);
    page.triggerShow();
    env.emitListener('onAppShow');
    expect(page.setDataCalls).toEqual([]);
  });

  it.each([
    { field: 'time', value: '业务时间' },
    { field: 'isRelativeAccurate', value: true },
  ])('D2 追时通知中业务占用 $field，保留业务数据并跳过两字段和订阅', async ({ field, value }) => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const release = requireBinding(serverTime.bindPages());
    const page = env.createPage();
    const stop = serverTime.subscribe(() => {
      page.data[field] = value;
    });

    vi.advanceTimersByTime(900);
    env.launchTo(page);
    stop();
    expect.soft(page.data).toEqual({ [field]: value });
    expect.soft(page.setDataCalls).toEqual([]);
    expect.soft(vi.getTimerCount()).toBe(0);
    env.emitListener('onAppRoute');
    expect(page.setDataCalls).toEqual([]);
    release();
  });

  it('D2 同页两个来源共用一次写入，追时中解绑全局仍保留 Behavior', async () => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const release = requireBinding(serverTime.bindPages());
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    env.launchTo(page);
    const stop = serverTime.subscribe(release);

    vi.advanceTimersByTime(900);
    env.emitListener('onAppRoute');
    stop();
    expect(page.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 900, isRelativeAccurate: false },
    ]);
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    expect(vi.getTimerCount()).toBe(1);
    page.triggerHide();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe.each(listenerPairs)('D3 $on', ({ on, off }) => {
    it.each(['登记前', '登记后'])('%s抛错只移除本次回调，保留业务监听且重试无叠加', async (stage) => {
      const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
      const onListener = readRegistrar(env.wx, on);
      const offListener = readRegistrar(env.wx, off);
      const businessListener = vi.fn();
      onListener(businessListener);
      const attempts: MockListener[] = [];
      const removed: MockListener[] = [];
      let shouldThrow = true;
      env.wx[on] = (listener: MockListener): void => {
        attempts.push(listener);
        if (!shouldThrow || stage === '登记后') {
          onListener(listener);
        }
        if (shouldThrow) {
          throw new Error('mock registration failed');
        }
      };
      env.wx[off] = (listener: MockListener): void => {
        removed.push(listener);
        offListener(listener);
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
        throw new Error('mock console unavailable');
      });
      const businessOnly = listenerPairs.map((pair) => Number(pair.on === on));
      const page = env.createPage();

      expect(serverTime.bindPages()).toBeUndefined();
      expect(serverTime.bindPages()).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect.soft(getListenerCounts(env)).toEqual(businessOnly);
      expect.soft(removed).toEqual(attempts);
      env.launchTo(page);
      expect(page.setDataCalls).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);

      shouldThrow = false;
      const release = requireBinding(serverTime.bindPages());
      expect.soft(getListenerCounts(env)).toEqual(businessOnly.map((count) => count + 1));
      env.launchTo(page);
      expect(page.setDataCalls).toEqual([{ time: initialTime, isRelativeAccurate: false }]);
      release();
      release();
      expect.soft(getListenerCounts(env)).toEqual(businessOnly);
      expect.soft(removed).toEqual(attempts);
      expect(vi.getTimerCount()).toBe(0);
      businessListener.mockClear();
      env.emitListener(on);
      expect(businessListener).toHaveBeenCalledTimes(1);
    });
  });

  it('D3 全局注册失败保留已活跃 Behavior 的共享恢复监听，重试仍然共用', async () => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    page.triggerShow();
    const registerHide = readRegistrar(env.wx, 'onAppHide');
    env.wx['onAppHide'] = (listener: MockListener): void => {
      registerHide(listener);
      throw new Error('mock AppHide registration failed after adding listener');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(serverTime.bindPages()).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect.soft(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    vi.advanceTimersByTime(900);
    env.emitListener('onAppShow');
    expect(page.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 900, isRelativeAccurate: false },
    ]);
    env.wx['onAppHide'] = registerHide;
    const release = requireBinding(serverTime.bindPages());
    expect.soft(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
    release();
    expect.soft(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    expect(vi.getTimerCount()).toBe(1);
    page.triggerUnload();
    expect.soft(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D3 替代宿主的 AppShow 登记抛错时保留原宿主的 Behavior 与业务监听', async () => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const businessListener = vi.fn();
    readRegistrar(env.wx, 'onAppShow')(businessListener);
    page.triggerShow();
    const replacement = installMiniProgramEnv({ sdkVersion: '3.19.0' });
    const replacementOn = readRegistrar(replacement.wx, 'onAppShow');
    replacement.wx['onAppShow'] = (listener: MockListener): void => {
      replacementOn(listener);
      throw new Error('mock replacement AppShow registration failed after adding listener');
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      expect(serverTime.bindPages()).toBeUndefined();
      expect.soft(getListenerCounts(replacement)).toEqual([0, 0, 0, 0, 0]);
      expect.soft(getListenerCounts(env)).toEqual([0, 0, 0, 2, 0]);
      vi.advanceTimersByTime(900);
      env.emitListener('onAppShow');
      expect(businessListener).toHaveBeenCalledTimes(1);
      expect(page.setDataCalls).toEqual([
        { time: initialTime, isRelativeAccurate: false },
        { time: initialTime + 900, isRelativeAccurate: false },
      ]);
    } finally {
      replacement.restore();
    }

    page.triggerHide();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['hide', 'detached', '正常隐藏'])('S27 注册 AppShow 期间的 %s 按原回调释放，业务监听保留', async (mode) => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const business = vi.fn();
    const register = readRegistrar(env.wx, 'onAppShow');
    const unregister = readRegistrar(env.wx, 'offAppShow');
    register(business);
    const attempts: MockListener[] = [];
    const removed: MockListener[] = [];
    env.wx['onAppShow'] = (listener: MockListener): void => {
      register(listener);
      attempts.push(listener);
      if (attempts.length === 1) {
        if (mode === 'hide') page.triggerHide();
        if (mode === 'detached') page.triggerUnload();
      }
    };
    env.wx['offAppShow'] = (listener: MockListener): void => {
      removed.push(listener);
      unregister(listener);
    };

    page.triggerShow();
    if (mode === '正常隐藏') page.triggerHide();
    const firstWrites = mode === '正常隐藏' ? 1 : 0;
    expect(page.setDataCalls).toHaveLength(firstWrites);
    expect(vi.getTimerCount()).toBe(0);
    env.emitListener('onAppShow');
    expect(business).toHaveBeenCalledTimes(1);
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    expect(attempts).toHaveLength(1);
    expect(removed).toEqual(attempts);

    vi.advanceTimersByTime(900);
    page.triggerShow();
    const disposed = mode === 'detached';
    expect(attempts).toHaveLength(disposed ? 1 : 2);
    expect(vi.getTimerCount()).toBe(disposed ? 0 : 1);
    expect(page.setDataCalls).toHaveLength(firstWrites + Number(!disposed));
    vi.advanceTimersByTime(500);
    attempts[0]?.();
    expect(page.setDataCalls).toHaveLength(firstWrites + Number(!disposed));
    env.emitListener('onAppShow');
    expect(business).toHaveBeenCalledTimes(2);
    expect(page.setDataCalls).toHaveLength(firstWrites + 2 * Number(!disposed));
    page.triggerUnload();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    expect(removed).toEqual(attempts);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S27 登记中同页重复显示不递归登记，首显和恢复各写一次', async () => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const register = readRegistrar(env.wx, 'onAppShow');
    const attempts = vi.fn((listener: MockListener) => {
      register(listener);
      if (attempts.mock.calls.length === 1) page.triggerShow();
    });
    env.wx['onAppShow'] = attempts;

    page.triggerShow();
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(page.setDataCalls).toEqual([{ time: initialTime, isRelativeAccurate: false }]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(900);
    env.emitListener('onAppShow');
    expect(page.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 900, isRelativeAccurate: false },
    ]);
    page.triggerHide();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S28 登记中另一页接入且原页卸载，仅为存活页保留一份恢复监听', async () => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const first = env.createPage({ behaviors: [serverTimeBehavior] });
    const second = env.createPage({ behaviors: [serverTimeBehavior] });
    const register = readRegistrar(env.wx, 'onAppShow');
    const attempts = vi.fn((listener: MockListener) => {
      if (attempts.mock.calls.length === 1) {
        second.triggerShow();
        first.triggerUnload();
      }
      register(listener);
    });
    env.wx['onAppShow'] = attempts;

    first.triggerShow();
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(900);
    env.emitListener('onAppShow');
    expect(first.setDataCalls).toEqual([]);
    expect(second.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 900, isRelativeAccurate: false },
    ]);
    second.triggerHide();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['成功', '登记后抛错'])('S28 全局登记期间逐页接入，全局%s仍保留活跃页', async (stage) => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const register = readRegistrar(env.wx, 'onAppShow');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const attempts: MockListener[] = [];
    const failed = stage === '登记后抛错';
    env.wx['onAppShow'] = (listener: MockListener): void => {
      register(listener);
      attempts.push(listener);
      if (attempts.length === 1) {
        page.triggerShow();
        if (failed) throw new Error('mock global registration failed');
      }
    };

    const release = serverTime.bindPages();
    expect(attempts).toHaveLength(failed ? 2 : 1);
    expect(warn).toHaveBeenCalledTimes(Number(failed));
    if (failed) {
      expect(release).toBeUndefined();
    } else {
      expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
      env.launchTo(page);
      requireBinding(release)();
    }
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(900);
    if (failed) attempts[0]?.();
    expect(page.setDataCalls).toHaveLength(1);
    env.emitListener('onAppShow');
    expect(page.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 900, isRelativeAccurate: false },
    ]);
    page.triggerUnload();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S28 逐页登记中全局接管并隐藏原页，旧登记不能覆盖全局监听', async () => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const top = env.createPage();
    const register = readRegistrar(env.wx, 'onAppShow');
    const attempts: MockListener[] = [];
    let unbind: (() => void) | undefined;
    env.wx['onAppShow'] = (listener: MockListener): void => {
      register(listener);
      attempts.push(listener);
      if (attempts.length === 1) {
        unbind = serverTime.bindPages();
        page.triggerHide();
      }
    };

    page.triggerShow();
    const release = requireBinding(unbind);
    expect(page.setDataCalls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
    env.launchTo(top);
    env.enterBackground();
    vi.advanceTimersByTime(900);
    attempts[0]?.();
    expect(top.setDataCalls).toHaveLength(1);
    env.enterForeground();
    expect(top.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 900, isRelativeAccurate: false },
    ]);
    release();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['登记', '撤销'])('S27 登记前同步隐藏、%s中再次显示，新回调有效且先前回调失效', async (stage) => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const register = readRegistrar(env.wx, 'onAppShow');
    const unregister = readRegistrar(env.wx, 'offAppShow');
    const attempts: MockListener[] = [];
    const removed: MockListener[] = [];
    env.wx['onAppShow'] = (listener: MockListener): void => {
      attempts.push(listener);
      if (attempts.length === 1) {
        page.triggerHide();
        if (stage === '登记') page.triggerShow();
      }
      register(listener);
    };
    env.wx['offAppShow'] = (listener: MockListener): void => {
      removed.push(listener);
      unregister(listener);
      if (removed.length === 1 && stage === '撤销') page.triggerShow();
    };

    page.triggerShow();
    expect(attempts).toHaveLength(2);
    expect(removed).toEqual([attempts[0]]);
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(900);
    attempts[0]?.();
    expect(page.setDataCalls).toEqual([{ time: initialTime, isRelativeAccurate: false }]);
    env.emitListener('onAppShow');
    expect(page.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 900, isRelativeAccurate: false },
    ]);
    page.triggerUnload();
    expect(removed).toEqual(attempts);
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S28 全局登记未返回时再次绑定，回滚嵌套尝试且外层可共享并独立释放', async () => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage();
    const register = readRegistrar(env.wx, 'onAppShow');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const nested: ((() => void) | undefined)[] = [];
    let registrations = 0;
    env.wx['onAppShow'] = (listener: MockListener): void => {
      register(listener);
      registrations += 1;
      if (registrations === 1) nested.push(serverTime.bindPages());
    };

    const release = requireBinding(serverTime.bindPages());
    expect(nested).toEqual([undefined]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('注册'));
    const releaseAgain = requireBinding(serverTime.bindPages());
    release();
    expect(registrations).toBe(1);
    expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
    env.launchTo(page);
    expect(page.setDataCalls).toEqual([{ time: initialTime, isRelativeAccurate: false }]);
    expect(vi.getTimerCount()).toBe(1);
    releaseAgain();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe.each(listenerPairs)('S25 $on', ({ on, off }) => {
    it.each(['首份', '第二份'])('登记后重入无效，先退%s仍共享监听并继续校时', async (order) => {
      const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const business = vi.fn();
      for (const pair of listenerPairs) readRegistrar(env.wx, pair.on)(business);
      const register = readRegistrar(env.wx, on);
      const nested: unknown[] = [];
      let entered = false;
      env.wx[on] = (listener: MockListener): void => {
        register(listener);
        if (entered) return;
        entered = true;
        nested.push(serverTime.bindPages(), serverTime.bindPages());
      };

      const first = requireBinding(serverTime.bindPages());
      expect.soft(nested).toEqual([undefined, undefined]);
      expect.soft(warn).toHaveBeenCalledTimes(1);
      expect.soft(warn).toHaveBeenCalledWith(expect.stringMatching(/bindPages.*3\.19\.0.*注册.*serverTimeBehavior/));
      const second = requireBinding(serverTime.bindPages());
      expect(first).not.toBe(second);
      const page = env.createPage();
      env.launchTo(page);
      expect.soft(getListenerCounts(env)).toEqual([2, 2, 2, 2, 2]);
      expect.soft(page.setDataCalls).toEqual([{ time: initialTime, isRelativeAccurate: false }]);
      const partial = order === '首份' ? first : second;
      const last = order === '首份' ? second : first;
      partial();
      partial();
      expect.soft(getListenerCounts(env)).toEqual([2, 2, 2, 2, 2]);
      expect.soft(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(900);
      expect(serverTime.syncByTimestamp(initialTime + 5_000)).toBe(true);
      expect.soft(page.setDataCalls).toEqual([
        { time: initialTime, isRelativeAccurate: false },
        { time: initialTime + 5_000, isRelativeAccurate: true },
      ]);
      last();
      last();
      expect.soft(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
      expect.soft(vi.getTimerCount()).toBe(0);
      business.mockClear();
      for (const pair of listenerPairs) env.emitListener(pair.on);
      expect(business).toHaveBeenCalledTimes(5);
      vi.advanceTimersByTime(2_000);
      expect(page.setDataCalls).toHaveLength(2);
    });

    it('登记前重入、登记后抛错及回滚中重入均不留监听，可正常重装', async () => {
      const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
      const register = readRegistrar(env.wx, on);
      const unregister = readRegistrar(env.wx, off);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const nested: unknown[] = [];
      const added: MockListener[] = [];
      const removed: MockListener[] = [];
      env.wx[on] = (listener: MockListener): void => {
        added.push(listener);
        const fail = added.length === 1;
        if (fail) nested.push(serverTime.bindPages());
        register(listener);
        if (fail) throw new Error('mock registration failed after adding');
      };
      env.wx[off] = (listener: MockListener): void => {
        removed.push(listener);
        if (removed.length === 1) nested.push(serverTime.bindPages());
        unregister(listener);
      };

      expect(serverTime.bindPages()).toBeUndefined();
      expect.soft(nested).toEqual([undefined, undefined]);
      expect.soft(warn).toHaveBeenCalledTimes(1);
      expect.soft(added).toHaveLength(1);
      expect.soft(removed).toEqual(added);
      expect.soft(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
      const release = requireBinding(serverTime.bindPages());
      const page = env.createPage();
      env.launchTo(page);
      added[0]?.({ page });
      vi.advanceTimersByTime(1_000);
      expect(page.setDataCalls).toHaveLength(2);
      expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
      release();
      expect(removed).toEqual(added);
      expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('末退撤销中重绑成功，旧清理和旧句柄不影响新一代', async () => {
      const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const unregister = readRegistrar(env.wx, off);
      const page = env.createPage();
      let next: (() => void) | undefined;
      env.wx[off] = (listener: MockListener): void => {
        if (next === undefined) {
          next = serverTime.bindPages();
          env.emitListener('onAppRoute');
        }
        unregister(listener);
      };
      const release = requireBinding(serverTime.bindPages());
      env.launchTo(page);
      release();
      const releaseNext = requireBinding(next);
      release();
      expect(warn).not.toHaveBeenCalled();
      expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(900);
      env.emitListener('onAppShow');
      expect(page.setDataCalls).toEqual([
        { time: initialTime, isRelativeAccurate: false },
        { time: initialTime, isRelativeAccurate: false },
        { time: initialTime + 900, isRelativeAccurate: false },
      ]);
      releaseNext();
      expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('S25 旧路由读栈时末退并重新绑定，旧调用返回不清新一代页面来源', async () => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    let release: (() => void) | undefined;
    let rebound: (() => void) | undefined;
    let entered = false;
    Object.defineProperty(globalThis, 'getCurrentPages', {
      configurable: true,
      value: () => {
        if (!entered) {
          entered = true;
          release?.();
          rebound = serverTime.bindPages();
          env.emitListener('onAppRoute');
        }
        return [...env.pageStack];
      },
    });
    release = requireBinding(serverTime.bindPages());
    const page = env.createPage();
    env.launchTo(page);
    const releaseNext = requireBinding(rebound);
    expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(page.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 1_000, isRelativeAccurate: false },
    ]);
    releaseNext();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S25 读取 wx 之前已占位，警告同步重入及抛错均不重复读取宿主', async () => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const nested: unknown[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      nested.push(serverTime.bindPages());
      throw new Error('mock logger failed');
    });
    let reads = 0;
    Object.defineProperty(globalThis, 'wx', {
      configurable: true,
      get() {
        reads += 1;
        if (reads === 1) nested.push(serverTime.bindPages());
        return env.wx;
      },
    });
    const release = requireBinding(serverTime.bindPages());
    expect(reads).toBe(1);
    expect(nested).toEqual([undefined, undefined]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/bindPages.*注册.*serverTime\.now/));
    expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
    release();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
  });

  it('S25 逆序回滚后的警告仍处于安装中，重入失败不阻碍后续静默重装', async () => {
    const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const removed: string[] = [];
    for (const { off } of listenerPairs) {
      const unregister = readRegistrar(env.wx, off);
      env.wx[off] = (listener: MockListener): void => {
        removed.push(off);
        unregister(listener);
      };
    }
    const register = readRegistrar(env.wx, 'onAppShow');
    env.wx['onAppShow'] = (listener: MockListener): void => {
      register(listener);
      env.wx['onAppShow'] = register;
      throw new Error('mock registration failed');
    };
    const nested: unknown[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      nested.push(serverTime.bindPages());
    });
    expect(serverTime.bindPages()).toBeUndefined();
    expect(removed).toEqual(['offAppShow', 'offAppHide', 'offBeforePageUnload', 'offAppRoute', 'offBeforeAppRoute']);
    expect(nested).toEqual([undefined]);
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    const release = requireBinding(serverTime.bindPages());
    expect(warn).toHaveBeenCalledTimes(1);
    release();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
  });

  it('S25 重入时全局与已有逐页来源共用一次写入，末退保留逐页与请求绑定', async () => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const original = env.wx['request'];
    const stopRequest = requireBinding(serverTime.syncByWxRequest());
    const wrapped = env.wx['request'];
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    page.triggerShow();
    const register = readRegistrar(env.wx, 'onAppHide');
    const nested: unknown[] = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    env.wx['onAppHide'] = (listener: MockListener): void => {
      register(listener);
      env.wx['onAppHide'] = register;
      nested.push(serverTime.bindPages());
    };
    const first = requireBinding(serverTime.bindPages());
    const second = requireBinding(serverTime.bindPages());
    expect(nested).toEqual([undefined]);
    env.launchTo(page);
    second();
    expect(getListenerCounts(env)).toEqual([1, 1, 1, 1, 1]);
    expect(serverTime.syncByTimestamp(initialTime + 5_000)).toBe(true);
    first();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 1, 0]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(900);
    env.emitListener('onAppShow');
    expect(page.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 5_000, isRelativeAccurate: true },
      { time: initialTime + 5_900, isRelativeAccurate: true },
    ]);
    page.triggerUnload();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 0, 0]);
    expect(vi.getTimerCount()).toBe(0);
    expect(wrapped).not.toBe(original);
    expect(env.wx['request']).toBe(wrapped);
    stopRequest();
    expect(env.wx['request']).toBe(original);
  });

  function interruptAppShow(page: MockPageInstance, count: number, stage = '登记') {
    const register = readRegistrar(env.wx, 'onAppShow');
    const unregister = readRegistrar(env.wx, 'offAppShow');
    const business = vi.fn();
    const added: MockListener[] = [];
    const removed: MockListener[] = [];
    register(business);
    env.wx['onAppShow'] = (listener: MockListener): void => {
      added.push(listener);
      if (added.length <= count) {
        page.triggerHide();
        if (stage === '登记') page.triggerShow();
      }
      register(listener);
    };
    env.wx['offAppShow'] = (listener: MockListener): void => {
      removed.push(listener);
      unregister(listener);
      if (stage === '撤销' && removed.length <= count) page.triggerShow();
    };
    return { added, removed, business };
  }

  it.each(['登记', '撤销'])('S27 连续两次在%s中重显，推进前补登一次且旧回调无效', async (stage) => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const { added, removed, business } = interruptAppShow(page, 2, stage);
    page.triggerShow();
    expect(added).toHaveLength(2);
    expect(removed).toEqual(added);
    await Promise.resolve();
    await Promise.resolve();
    expect.soft(added).toHaveLength(3);
    expect.soft(removed).toEqual(added.slice(0, 2));
    expect.soft(env.getListenerCount('onAppShow')).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    const visible = { time: initialTime, isRelativeAccurate: false };
    vi.advanceTimersByTime(900);
    for (const stale of removed) stale();
    expect(page.setDataCalls).toEqual([visible, visible]);
    env.emitListener('onAppShow');
    expect(business).toHaveBeenCalledTimes(1);
    expect.soft(page.setDataCalls).toEqual([visible, visible, { time: initialTime + 900, isRelativeAccurate: false }]);
    page.triggerUnload();
    expect(removed).toEqual(added);
    expect(env.getListenerCount('onAppShow')).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['隐藏', '销毁'])('S27 微任务补登前末页%s，旧需求不复活', async (exit) => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const { added, removed, business } = interruptAppShow(page, 2);
    page.triggerShow();
    if (exit === '隐藏') page.triggerHide();
    else page.triggerUnload();
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(2_000);
    env.emitListener('onAppShow');
    expect(business).toHaveBeenCalledTimes(1);
    expect(added).toHaveLength(2);
    expect(removed).toEqual(added);
    expect(page.setDataCalls).toHaveLength(2);
    expect(env.getListenerCount('onAppShow')).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S27 旧需求隐藏再显示，新一代的补登不被旧微任务消耗', async () => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const { added, removed } = interruptAppShow(page, 4);
    page.triggerShow();
    page.triggerHide();
    const beforeNewTask = Promise.resolve().then(() => added.length);
    page.triggerShow();
    expect(added).toHaveLength(4);
    expect(await beforeNewTask).toBe(4);
    expect(added).toHaveLength(5);
    expect(removed).toEqual(added.slice(0, 4));
    expect(env.getListenerCount('onAppShow')).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    page.triggerHide();
    expect(removed).toEqual(added);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S28 微任务补登前另一页接入且原页销毁，仍只恢复存活页一次', async () => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const other = env.createPage({ behaviors: [serverTimeBehavior] });
    const { added, removed } = interruptAppShow(page, 2);
    page.triggerShow();
    other.triggerShow();
    page.triggerUnload();
    await Promise.resolve();
    await Promise.resolve();
    expect(added).toHaveLength(3);
    expect(env.getListenerCount('onAppShow')).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(900);
    env.emitListener('onAppShow');
    expect(page.setDataCalls).toHaveLength(2);
    expect(other.setDataCalls).toEqual([
      { time: initialTime, isRelativeAccurate: false },
      { time: initialTime + 900, isRelativeAccurate: false },
    ]);
    other.triggerHide();
    expect(removed).toEqual(added);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S27 微任务补登前全局接管，撤销全局后仍复用逐页监听', async () => {
    const { serverTime, serverTimeBehavior } =
      await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const { added, removed } = interruptAppShow(page, 2);
    page.triggerShow();
    const release = requireBinding(serverTime.bindPages());
    await Promise.resolve();
    await Promise.resolve();
    expect(getListenerCounts(env)).toEqual([1, 1, 1, 2, 1]);
    expect(added).toHaveLength(3);
    release();
    expect(getListenerCounts(env)).toEqual([0, 0, 0, 2, 0]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(900);
    env.emitListener('onAppShow');
    expect(page.setDataCalls).toHaveLength(3);
    expect(page.data['time']).toBe(initialTime + 900);
    page.triggerUnload();
    expect(removed).toEqual(added);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S27 多次重显耗尽当轮补登后不空转，干扰结束后随原节拍恢复', async () => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const { added, removed } = interruptAppShow(page, 7);
    page.triggerShow();
    expect(added).toHaveLength(2);
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
    expect.soft(added).toHaveLength(3);
    expect(removed).toEqual(added);
    expect(vi.getTimerCount()).toBe(1);
    for (let tick = 1; tick <= 6; tick += 1) {
      const before = added.length;
      vi.advanceTimersByTime(1_000);
      for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
      expect(added.length - before).toBeLessThanOrEqual(3);
      expect(vi.getTimerCount()).toBe(1);
      expect(page.data['time']).toBe(initialTime + tick * 1_000);
    }
    expect(added).toHaveLength(8);
    expect(removed).toEqual(added.slice(0, 7));
    expect(env.getListenerCount('onAppShow')).toBe(2);
    const beforeResume = page.setDataCalls.length;
    vi.advanceTimersByTime(900);
    env.emitListener('onAppShow');
    expect(page.setDataCalls).toHaveLength(beforeResume + 1);
    expect(page.data['time']).toBe(initialTime + 6_900);
    page.triggerHide();
    expect(removed).toEqual(added);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S27 每次登记都同步重显时，每拍有界且隐藏后没有待恢复工作', async () => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const { added, removed } = interruptAppShow(page, Number.POSITIVE_INFINITY);
    page.triggerShow();
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    expect(added).toHaveLength(3);
    for (let tick = 1; tick <= 3; tick += 1) {
      const before = added.length;
      vi.advanceTimersByTime(1_000);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      expect(added.length - before).toBeGreaterThan(0);
      expect(added.length - before).toBeLessThanOrEqual(3);
      expect(removed).toEqual(added);
      expect(page.data['time']).toBe(initialTime + tick * 1_000);
      expect(vi.getTimerCount()).toBe(1);
    }
    page.triggerHide();
    const attempts = added.length;
    vi.advanceTimersByTime(3_000);
    await Promise.resolve();
    expect(added).toHaveLength(attempts);
    expect(env.getListenerCount('onAppShow')).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['登记抛错', '缺少配对接口'])('S27 补登遇到%s，保留计时但不自动重试', async (failure) => {
    const { serverTimeBehavior } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    const { added, removed } = interruptAppShow(page, 2);
    page.triggerShow();
    const register = readRegistrar(env.wx, 'onAppShow');
    const unregister = readRegistrar(env.wx, 'offAppShow');
    if (failure === '登记抛错') {
      env.wx['onAppShow'] = (listener: MockListener): void => {
        register(listener);
        throw new Error('mock deferred registration failed');
      };
    } else {
      env.wx['offAppShow'] = undefined;
    }
    await Promise.resolve();
    await Promise.resolve();
    const expected = failure === '登记抛错' ? 3 : 2;
    expect(added).toHaveLength(expected);
    expect(removed).toEqual(added);
    env.wx['onAppShow'] = register;
    env.wx['offAppShow'] = unregister;
    vi.advanceTimersByTime(3_000);
    await Promise.resolve();
    expect(added).toHaveLength(expected);
    expect(env.getListenerCount('onAppShow')).toBe(1);
    expect(page.data['time']).toBe(initialTime + 3_000);
    page.triggerHide();
    page.triggerShow();
    expect(added).toHaveLength(expected + 1);
    page.triggerUnload();
    expect(removed).toEqual(added);
    expect(vi.getTimerCount()).toBe(0);
  });
});
