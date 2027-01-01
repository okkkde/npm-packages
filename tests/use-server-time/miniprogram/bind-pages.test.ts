import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MiniProgramServerTimeClock } from '../../../packages/use-server-time/src/miniprogram/index.js';
import { installMiniProgramEnv } from './mock-miniprogram.js';
import type { MockMiniProgramEnv } from './mock-miniprogram.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type AssertTrue<T extends true> = T;

// 类型级无参断言：严格确保 bindPages 不接受路径列表或任何参数（无 @ts-expect-error）
type BindPagesParams = Parameters<MiniProgramServerTimeClock['bindPages']>;
const assertBindPagesZeroArgs: AssertTrue<Equal<BindPagesParams, []>> = true;

type MiniProgramModule = typeof import('../../../packages/use-server-time/src/miniprogram/index.js');
type CoreModule = typeof import('../../../packages/use-server-time/src/core/index.js');

async function loadFreshMiniProgramModule(): Promise<{
  mp: MiniProgramModule;
  core: CoreModule;
}> {
  vi.resetModules();
  const [mp, core] = await Promise.all([
    import('../../../packages/use-server-time/src/miniprogram/index.js'),
    import('../../../packages/use-server-time/src/core/index.js'),
  ]);
  return { mp, core };
}

describe('微信小程序无参 bindPages() 与双模式共存（4.4 & 4.5）', () => {
  let env: MockMiniProgramEnv | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, 0));
  });

  afterEach(() => {
    env?.restore();
    env = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('类型检查确认 bindPages 严格无参；App.onLaunch 启用不读页栈、不替换全局构造器，覆盖首页/分包/新增页/标签页/无时间模板页/同路径多实例/前后台/返回与重启', async () => {
    expect(assertBindPagesZeroArgs).toBe(true);

    env = installMiniProgramEnv({ sdkVersion: '3.5.5' });
    const fakePageCtor = vi.fn();
    const fakeComponentCtor = vi.fn();
    Object.defineProperty(globalThis, 'Page', {
      value: fakePageCtor,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'Component', {
      value: fakeComponentCtor,
      writable: true,
      configurable: true,
    });

    const {
      mp: { serverTime },
      core: { getCoreClockInternal },
    } = await loadFreshMiniProgramModule();
    const internal = getCoreClockInternal(serverTime);

    // App.onLaunch 仅调用一次无参 bindPages()
    const unbind = serverTime.bindPages();
    expect(typeof unbind).toBe('function');
    expect(env.getCurrentPagesCallCount()).toBe(0);
    expect(Reflect.get(globalThis, 'Page')).toBe(fakePageCtor);
    expect(Reflect.get(globalThis, 'Component')).toBe(fakeComponentCtor);
    expect(internal?.hasActiveTimer()).toBe(false);

    // 冷启动阶段 onAppShow 早于首次 onAppRoute：不提前写页栈
    env.emitListener('onAppShow');
    expect(env.getCurrentPagesCallCount()).toBe(0);

    // 1. 冷启动进入首页（无 Behavior），页面 onShow 可早于首次写入
    let homeShowSawTime = false;
    const homePage = env.createPage({
      route: 'pages/home/index',
      onShow: () => {
        homeShowSawTime = 'time' in homePage.data;
      },
    });
    env.launchTo(homePage);
    expect(homeShowSawTime).toBe(false);
    expect(homePage.setDataCalls).toEqual([{ time: Date.UTC(2026, 0, 1, 0, 0, 0), isRelativeAccurate: false }]);
    expect(internal?.hasActiveTimer()).toBe(true);

    vi.advanceTimersByTime(1000);
    expect(homePage.setDataCalls).toHaveLength(2);

    // 2. 跳转普通分包页
    const subpkgPage = env.createPage({ route: 'subpkg/order/index' });
    env.navigateTo(subpkgPage);
    const homeCallsWhenHidden = homePage.setDataCalls.length;
    expect(subpkgPage.setDataCalls).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(subpkgPage.setDataCalls).toHaveLength(2);
    expect(homePage.setDataCalls.length).toBe(homeCallsWhenHidden); // 隐藏页零回写

    // 3. 同路径多实例（再次进入 subpkg/order/index）
    const subpkgPageInstance2 = env.createPage({ route: 'subpkg/order/index' });
    env.navigateTo(subpkgPageInstance2);
    const subpkg1CallsWhenHidden = subpkgPage.setDataCalls.length;
    expect(subpkgPageInstance2.setDataCalls).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(subpkgPageInstance2.setDataCalls).toHaveLength(2);
    expect(subpkgPage.setDataCalls.length).toBe(subpkg1CallsWhenHidden);

    // 4. 返回上一实例，卸载的实例永久作废
    env.navigateBack();
    const instance2CallsAfterBack = subpkgPageInstance2.setDataCalls.length;
    expect(subpkgPage.setDataCalls.length).toBe(subpkg1CallsWhenHidden + 1);
    vi.advanceTimersByTime(1000);
    expect(subpkgPage.setDataCalls.length).toBe(subpkg1CallsWhenHidden + 2);
    expect(subpkgPageInstance2.setDataCalls.length).toBe(instance2CallsAfterBack);

    // 5. redirectTo 替换栈顶后，旧页永久作废、新页仅发送 time/isRelativeAccurate 两字段，校时同步仅写入可见栈顶
    const redirectedPage = env.createPage({ route: 'pages/redirect-target/index' });
    env.redirectTo(redirectedPage);
    expect(redirectedPage.setDataCalls).toHaveLength(1);
    expect(Object.keys(redirectedPage.setDataCalls[0] ?? {}).sort()).toEqual(['isRelativeAccurate', 'time']);
    const homeCallsBeforeCalib = homePage.setDataCalls.length;
    const calibratedMs = Date.UTC(2026, 0, 1, 0, 2, 0);
    expect(serverTime.syncByTimestamp(calibratedMs)).toBe(true);
    expect(redirectedPage.setDataCalls[redirectedPage.setDataCalls.length - 1]).toEqual({
      time: calibratedMs,
      isRelativeAccurate: true,
    });
    expect(homePage.setDataCalls.length).toBe(homeCallsBeforeCalib);

    // 6. 切换标签页（含无时间模板的普通页，仍按可见栈顶更新）
    const tabNoClockPage = env.createPage({ route: 'pages/about/index' });
    env.switchTab(tabNoClockPage);
    expect(tabNoClockPage.setDataCalls).toHaveLength(1);

    // 7. 切到后台：停写停表，但保留 5 个全局监听
    env.enterBackground();
    const tabCallsBeforeBg = tabNoClockPage.setDataCalls.length;
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(env.getListenerCount('onAppRoute')).toBe(1);
    expect(env.getListenerCount('onAppShow')).toBe(1);
    vi.advanceTimersByTime(3000);
    expect(tabNoClockPage.setDataCalls.length).toBe(tabCallsBeforeBg);

    // 8. 切回前台：重核栈顶并立即恢复写入
    env.enterForeground();
    expect(tabNoClockPage.setDataCalls.length).toBe(tabCallsBeforeBg + 1);
    expect(internal?.hasActiveTimer()).toBe(true);

    // 9. 新增页面并通过 reLaunch 重新启动
    const freshPage = env.createPage({ route: 'pages/new-feature/index' });
    env.reLaunch(freshPage);
    const tabCallsAfterRelaunch = tabNoClockPage.setDataCalls.length;
    expect(freshPage.setDataCalls).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(freshPage.setDataCalls).toHaveLength(2);
    expect(tabNoClockPage.setDataCalls.length).toBe(tabCallsAfterRelaunch);

    // 10. 解绑全部监听并停表
    unbind?.();
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(env.getListenerCount('onBeforeAppRoute')).toBe(0);
    expect(env.getListenerCount('onAppRoute')).toBe(0);
    expect(env.getListenerCount('onBeforePageUnload')).toBe(0);
    expect(env.getListenerCount('onAppShow')).toBe(0);
    expect(env.getListenerCount('onAppHide')).toBe(0);
  });

  it('双模式共存：同页仅订阅和写入一次、复用 onAppShow、解绑全局保留 Behavior 页与请求绑定；重绑不误判本包写入', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const {
      mp: { serverTime, serverTimeBehavior },
      core: { getCoreClockInternal },
    } = await loadFreshMiniProgramModule();
    const internal = getCoreClockInternal(serverTime);

    const unbindRequest = serverTime.syncByWxRequest();
    const unbindGlobal1 = serverTime.bindPages();
    const unbindGlobal2 = serverTime.bindPages();
    expect(typeof unbindRequest).toBe('function');
    expect(typeof unbindGlobal1).toBe('function');
    expect(typeof unbindGlobal2).toBe('function');
    expect(env.getListenerCount('onAppRoute')).toBe(1);
    expect(env.getListenerCount('onAppShow')).toBe(1);

    const dualPage = env.createPage({
      route: 'pages/dual/index',
      behaviors: [serverTimeBehavior],
    });
    env.launchTo(dualPage);
    // Behavior show 与全局 onAppRoute 重叠，仅写入一次且共用一个 onAppShow
    expect(dualPage.setDataCalls).toHaveLength(1);
    expect(env.getListenerCount('onAppShow')).toBe(1);

    vi.advanceTimersByTime(1000);
    expect(dualPage.setDataCalls).toHaveLength(2); // 每秒仍只写一次

    // 交叉幂等解绑
    unbindGlobal1?.();
    unbindGlobal1?.();
    expect(env.getListenerCount('onAppRoute')).toBe(1);

    // 末次解绑全局：释放全局专属监听，但 dualPage 有 Behavior 仍继续更新且保留 onAppShow，请求绑定仍在
    unbindGlobal2?.();
    unbindGlobal2?.();
    expect(env.getListenerCount('onBeforeAppRoute')).toBe(0);
    expect(env.getListenerCount('onAppRoute')).toBe(0);
    expect(env.getListenerCount('onBeforePageUnload')).toBe(0);
    expect(env.getListenerCount('onAppHide')).toBe(0);
    expect(env.getListenerCount('onAppShow')).toBe(1); // 仍由 Behavior 持有

    vi.advanceTimersByTime(1000);
    expect(dualPage.setDataCalls).toHaveLength(3);

    // 重新启用全局并再次进入已由本包写入的页面，绝不误判为字段冲突
    const unbindGlobal3 = serverTime.bindPages();
    expect(typeof unbindGlobal3).toBe('function');
    const plainPage = env.createPage({ route: 'pages/plain/index' });
    env.navigateTo(plainPage);
    expect(plainPage.setDataCalls).toHaveLength(1);
    unbindGlobal3?.();
    const plainCallsAfterUnbind = plainPage.setDataCalls.length;
    vi.advanceTimersByTime(1000);
    expect(plainPage.setDataCalls.length).toBe(plainCallsAfterUnbind);

    // 再次全局绑定并回到 plainPage（此时 plainPage.data 已有本包上次写入的 time / isRelativeAccurate）
    const unbindGlobal4 = serverTime.bindPages();
    env.emitListener('onAppRoute', { path: plainPage.route });
    expect(plainPage.setDataCalls.length).toBe(plainCallsAfterUnbind + 1);

    // 清理全部
    unbindGlobal4?.();
    dualPage.triggerUnload();
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(env.getListenerCount('onAppShow')).toBe(0);

    // 请求绑定始终独立保留，直到显式解绑
    const wrappedReq = env.wx['request'];
    if (typeof wrappedReq === 'function') {
      Reflect.apply(wrappedReq, env.wx, [{ url: 'https://api.example.com/still-bound' }]);
    }
    env.requestTasks[0]?.succeed(200, { Date: 'Thu, 01 Jan 2026 00:05:00 GMT' });
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(true);
    unbindRequest?.();
  });

  it('全局模式字段冲突保护与部分安装失败原子回滚；降级后已声明 Behavior 页继续更新、未声明页不写入', async () => {
    // 1. 字段冲突保护
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const { mp: mod1, core: core1 } = await loadFreshMiniProgramModule();
    const internal1 = core1.getCoreClockInternal(mod1.serverTime);
    const unbind = mod1.serverTime.bindPages();

    const conflictedPage = env.createPage({
      route: 'pages/conflict/index',
      data: { time: 12345 },
    });
    const conflictedAccuratePage = env.createPage({
      route: 'pages/conflict-accurate/index',
      data: { isRelativeAccurate: false },
    });
    env.launchTo(conflictedPage);
    expect(conflictedPage.setDataCalls).toHaveLength(0);
    expect(conflictedPage.data['time']).toBe(12345);
    expect('isRelativeAccurate' in conflictedPage.data).toBe(false);
    expect(internal1?.hasActiveTimer()).toBe(false);

    env.navigateTo(conflictedAccuratePage);
    expect(conflictedAccuratePage.setDataCalls).toHaveLength(0);
    expect('time' in conflictedAccuratePage.data).toBe(false);
    expect(internal1?.hasActiveTimer()).toBe(false);

    const healthyPage = env.createPage({ route: 'pages/healthy/index' });
    env.navigateTo(healthyPage);
    expect(healthyPage.setDataCalls).toHaveLength(1);
    expect(internal1?.hasActiveTimer()).toBe(true);
    unbind?.();

    // 2. 低版本与部分注册抛错原子回滚，降级后已声明 Behavior 页继续更新、未声明页不写入且不影响请求校时与 now()
    env.restore();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    env = installMiniProgramEnv({ sdkVersion: '3.4.0' });
    const { mp: modLow } = await loadFreshMiniProgramModule();
    expect(modLow.serverTime.bindPages()).toBeUndefined();
    const unbindLowReq = modLow.serverTime.syncByWxRequest();
    expect(typeof unbindLowReq).toBe('function');
    const lowBehaviorPage = env.createPage({
      route: 'pages/low-behavior/index',
      behaviors: [modLow.serverTimeBehavior],
    });
    const lowPlainPage = env.createPage({ route: 'pages/low-plain/index' });
    env.launchTo(lowBehaviorPage);
    expect(lowBehaviorPage.setDataCalls).toHaveLength(1);
    env.navigateTo(lowPlainPage);
    expect(lowPlainPage.setDataCalls).toHaveLength(0);
    expect(modLow.serverTime.now()).toBe(Date.UTC(2026, 0, 1, 0, 0, 0));
    lowBehaviorPage.triggerUnload();
    unbindLowReq?.();

    env.restore();
    env = installMiniProgramEnv({ sdkVersion: '3.18.3', throwOnRegister: 'onAppHide' });
    const { mp: mod2 } = await loadFreshMiniProgramModule();

    expect(mod2.serverTime.bindPages()).toBeUndefined();
    expect(env.getListenerCount('onBeforeAppRoute')).toBe(0);
    expect(env.getListenerCount('onAppRoute')).toBe(0);
    expect(env.getListenerCount('onBeforePageUnload')).toBe(0);
    expect(env.getListenerCount('onAppHide')).toBe(0);
    expect(env.getListenerCount('onAppShow')).toBe(0);

    const behaviorPage = env.createPage({
      route: 'pages/with-behavior/index',
      behaviors: [mod2.serverTimeBehavior],
    });
    const plainPage = env.createPage({ route: 'pages/no-behavior/index' });
    env.launchTo(behaviorPage);
    expect(behaviorPage.setDataCalls).toHaveLength(1);
    env.navigateTo(plainPage);
    expect(plainPage.setDataCalls).toHaveLength(0);

    behaviorPage.triggerUnload();
    warnSpy.mockRestore();
  });

  it('onBeforeAppRoute 路由未定期间切回前台不误写旧页；onBeforePageUnload 精准作废卸载页', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const {
      mp: { serverTime },
    } = await loadFreshMiniProgramModule();
    const unbind = serverTime.bindPages();

    const pageA = env.createPage({ route: 'pages/a/index' });
    env.launchTo(pageA);
    expect(pageA.setDataCalls).toHaveLength(1);

    // 路由开始但尚未完成时触发 onAppShow，不得向暂停中的旧页写入
    env.emitListener('onBeforeAppRoute', { path: 'pages/b/index' });
    vi.advanceTimersByTime(1000);
    env.emitListener('onAppShow');
    expect(pageA.setDataCalls).toHaveLength(1);

    // 路由完成到 pageB
    const pageB = env.createPage({ route: 'pages/b/index' });
    env.pageStack.push(pageB);
    env.emitListener('onAppRoute', { path: pageB.route, webviewId: pageB.__wxWebviewId__ });
    expect(pageB.setDataCalls).toHaveLength(1);

    // 触发无参 onBeforePageUnload 作废当前页 pageB
    env.emitListener('onBeforePageUnload');
    vi.advanceTimersByTime(1000);
    expect(pageB.setDataCalls).toHaveLength(1);

    // 即使 onAppRoute 再次命中已作废实例 pageB 也不再写入
    env.emitListener('onAppRoute', { path: pageB.route });
    expect(pageB.setDataCalls).toHaveLength(1);

    unbind?.();
  });
});
