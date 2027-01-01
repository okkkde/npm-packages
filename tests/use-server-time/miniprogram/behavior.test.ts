import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMiniProgramEnv } from './mock-miniprogram.js';
import type { MockMiniProgramEnv } from './mock-miniprogram.js';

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

describe('微信小程序 serverTimeBehavior 与独立导出（4.3 & 4.5）', () => {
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

  it('无全局 wx/Behavior 时可安全导入且仅公开 serverTime 与 serverTimeBehavior，不启表、不抛错', async () => {
    env = installMiniProgramEnv({ omitBehavior: true });
    Reflect.deleteProperty(globalThis, 'wx');
    Reflect.deleteProperty(globalThis, 'getCurrentPages');

    const { mp: mod, core } = await loadFreshMiniProgramModule();
    const exportKeys = Object.keys(mod).sort();
    expect(exportKeys).toEqual(['serverTime', 'serverTimeBehavior']);
    expect(mod.serverTimeBehavior).toBe('');
    expect('createServerTime' in mod).toBe(false);
    expect('useServerTime' in mod).toBe(false);
    expect('syncByAxios' in mod.serverTime).toBe(false);
    expect('syncByAxiosResponse' in mod).toBe(false);
    expect('dispose' in mod.serverTime).toBe(false);

    const internal = core.getCoreClockInternal(mod.serverTime);
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(mod.serverTime.now()).toBe(Date.UTC(2026, 0, 1, 0, 0, 0));
    expect(mod.serverTime.syncByTimestamp(Date.UTC(2026, 0, 1, 0, 0, 5))).toBe(true);
    expect(mod.serverTime.now()).toBe(Date.UTC(2026, 0, 1, 0, 0, 5));
    expect(internal?.hasActiveTimer()).toBe(false);
  });

  it('覆盖首显、持续更新、重复显示幂等不重排计时器、隐藏停写、切后台恢复合并、卸载永久释放、重进新实例及多页隔离归零', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const {
      mp: { serverTime, serverTimeBehavior },
      core: { getCoreClockInternal },
    } = await loadFreshMiniProgramModule();
    const internal = getCoreClockInternal(serverTime);

    expect(serverTimeBehavior.length).toBeGreaterThan(0);
    expect(env.getListenerCount('onAppShow')).toBe(0);
    expect(internal?.hasActiveTimer()).toBe(false);

    let page1ShowCount = 0;
    let page1HideCount = 0;
    let page1UnloadCount = 0;

    const page1 = env.createPage({
      route: 'pages/home/index',
      behaviors: [serverTimeBehavior],
      onShow: () => {
        page1ShowCount += 1;
      },
      onHide: () => {
        page1HideCount += 1;
      },
      onUnload: () => {
        page1UnloadCount += 1;
      },
    });

    // Behavior 定义不预填 time / isRelativeAccurate
    expect('time' in page1.data).toBe(false);
    expect('isRelativeAccurate' in page1.data).toBe(false);

    // 1. 首显立即重算并用同一次 setData 写两字段
    page1.triggerShow();
    expect(page1ShowCount).toBe(1);
    expect(page1.setDataCalls).toEqual([{ time: Date.UTC(2026, 0, 1, 0, 0, 0), isRelativeAccurate: false }]);
    expect(internal?.hasActiveTimer()).toBe(true);
    expect(env.getListenerCount('onAppShow')).toBe(1);

    // 2. 500ms 后重复显示：快照未变则不重复写，且不重排原本 1000ms 节拍
    vi.advanceTimersByTime(500);
    page1.triggerShow();
    expect(page1ShowCount).toBe(2);
    expect(page1.setDataCalls).toHaveLength(2); // 时间推进了 500ms，refreshNow 立即同步到 00:00:00.500
    expect(page1.setDataCalls[1]).toEqual({ time: Date.UTC(2026, 0, 1, 0, 0, 0, 500), isRelativeAccurate: false });

    // 同一毫秒内重复显示完全幂等不写 setData
    page1.triggerShow();
    expect(page1.setDataCalls).toHaveLength(2);

    // 再过 500ms 应恰好触发原 1000ms 节拍（证明重复显示没有把计时器重置到 +1000ms）
    vi.advanceTimersByTime(500);
    expect(page1.setDataCalls).toHaveLength(3);
    expect(page1.setDataCalls[2]).toEqual({ time: Date.UTC(2026, 0, 1, 0, 0, 1), isRelativeAccurate: false });

    // 3. 多实例并存，onAppShow 仍复用为 1 个监听
    const page2 = env.createPage({
      route: 'pages/detail/index',
      behaviors: [serverTimeBehavior],
    });
    page2.triggerShow();
    expect(env.getListenerCount('onAppShow')).toBe(1);
    expect(page2.setDataCalls).toHaveLength(1);

    // 4. 后台恢复触发 wx.onAppShow 后紧接页面 show，合并为一次写入
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, 10));
    env.emitListener('onAppShow');
    const callsAfterAppShow = page1.setDataCalls.length;
    page1.triggerShow();
    expect(page1.setDataCalls.length).toBe(callsAfterAppShow);
    expect(page1.data['time']).toBe(Date.UTC(2026, 0, 1, 0, 0, 10));

    // 5. page1 隐藏停写，不影响 page2 继续更新
    page1.triggerHide();
    expect(page1HideCount).toBe(1);
    const page1CallsBeforeTick = page1.setDataCalls.length;
    const page2CallsBeforeTick = page2.setDataCalls.length;
    vi.advanceTimersByTime(1000);
    expect(page1.setDataCalls.length).toBe(page1CallsBeforeTick);
    expect(page2.setDataCalls.length).toBe(page2CallsBeforeTick + 1);

    // 6. page1 重显立即写入（本包既有写入不误判字段冲突）
    page1.triggerShow();
    expect(page1.setDataCalls.length).toBe(page1CallsBeforeTick + 1);

    // 7. page1 卸载永久释放；迟到 show 不再写入
    page1.triggerUnload();
    expect(page1UnloadCount).toBe(1);
    const page1CallsAfterUnload = page1.setDataCalls.length;
    vi.advanceTimersByTime(1000);
    page1.triggerShow();
    expect(page1.setDataCalls.length).toBe(page1CallsAfterUnload);

    // 8. page2 仍不受影响；最后活跃页退出后计时器与恢复监听归零
    expect(internal?.hasActiveTimer()).toBe(true);
    expect(env.getListenerCount('onAppShow')).toBe(1);
    page2.triggerUnload();
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(internal?.getSubscriberCount()).toBe(0);
    expect(env.getListenerCount('onAppShow')).toBe(0);

    // 9. 重新进入同一路径创建新页面实例，正常接入
    const page1Reentered = env.createPage({
      route: 'pages/home/index',
      behaviors: [serverTimeBehavior],
    });
    page1Reentered.triggerShow();
    expect(page1Reentered.setDataCalls).toHaveLength(1);
    page1Reentered.triggerUnload();
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(env.getListenerCount('onAppShow')).toBe(0);
  });

  it('字段冲突保护：业务已有 time 或 isRelativeAccurate 任一字段时跳过两字段写入与订阅，其他页面照常运行', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const {
      mp: { serverTime, serverTimeBehavior },
      core: { getCoreClockInternal },
    } = await loadFreshMiniProgramModule();
    const internal = getCoreClockInternal(serverTime);

    const conflictTimePage = env.createPage({
      route: 'pages/conflict-time/index',
      behaviors: [serverTimeBehavior],
      data: { time: 'custom-time' },
    });
    const conflictAccuratePage = env.createPage({
      route: 'pages/conflict-accurate/index',
      behaviors: [serverTimeBehavior],
      data: { isRelativeAccurate: false },
    });

    conflictTimePage.triggerShow();
    conflictAccuratePage.triggerShow();
    expect(conflictTimePage.setDataCalls).toHaveLength(0);
    expect(conflictAccuratePage.setDataCalls).toHaveLength(0);
    expect(conflictTimePage.data['time']).toBe('custom-time');
    expect('isRelativeAccurate' in conflictTimePage.data).toBe(false);
    expect('time' in conflictAccuratePage.data).toBe(false);
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(env.getListenerCount('onAppShow')).toBe(0);

    const normalPage = env.createPage({
      route: 'pages/normal/index',
      behaviors: [serverTimeBehavior],
      data: { title: 'ok' },
    });
    normalPage.triggerShow();
    expect(normalPage.setDataCalls).toHaveLength(1);
    expect(internal?.hasActiveTimer()).toBe(true);

    vi.advanceTimersByTime(1000);
    expect(normalPage.setDataCalls).toHaveLength(2);
    expect(conflictTimePage.setDataCalls).toHaveLength(0);
    expect(conflictAccuratePage.setDataCalls).toHaveLength(0);

    normalPage.triggerUnload();
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(env.getListenerCount('onAppShow')).toBe(0);
  });

  it('缺少配对 wx.offAppShow 时不注册恢复监听，但页面自身仍可正常订阅更新', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3', missingListeners: ['offAppShow'] });
    const {
      mp: { serverTime, serverTimeBehavior },
      core: { getCoreClockInternal },
    } = await loadFreshMiniProgramModule();
    const internal = getCoreClockInternal(serverTime);

    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    page.triggerShow();
    expect(page.setDataCalls).toHaveLength(1);
    expect(env.getListenerCount('onAppShow')).toBe(0);
    expect(internal?.hasActiveTimer()).toBe(true);

    vi.advanceTimersByTime(1000);
    expect(page.setDataCalls).toHaveLength(2);

    page.triggerUnload();
    expect(internal?.hasActiveTimer()).toBe(false);
  });

  it('路由跳转返回、校时状态同步仅发两字段，且单页 setData 异常隔离不影响其他活跃页', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const {
      mp: { serverTime, serverTimeBehavior },
      core: { getCoreClockInternal },
    } = await loadFreshMiniProgramModule();
    const internal = getCoreClockInternal(serverTime);

    const pageA = env.createPage({
      route: 'pages/a/index',
      behaviors: [serverTimeBehavior],
    });
    const pageB = env.createPage({
      route: 'pages/b/index',
      behaviors: [serverTimeBehavior],
    });
    const brokenPage = env.createPage({
      route: 'pages/broken/index',
      behaviors: [serverTimeBehavior],
      setDataThrows: true,
    });

    env.launchTo(pageA);
    expect(pageA.setDataCalls).toHaveLength(1);
    expect(Object.keys(pageA.setDataCalls[0] ?? {}).sort()).toEqual(['isRelativeAccurate', 'time']);

    // 跳转到 pageB，pageA 隐藏停写
    env.navigateTo(pageB);
    brokenPage.triggerShow();
    const pageACallsBeforeSync = pageA.setDataCalls.length;
    const pageBCallsBeforeSync = pageB.setDataCalls.length;

    // 校时后立即向活跃页写入 { time, isRelativeAccurate: true }，brokenPage 异常不影响 pageB
    const calibratedMs = Date.UTC(2026, 0, 1, 0, 1, 0);
    expect(serverTime.syncByTimestamp(calibratedMs)).toBe(true);
    expect(pageA.setDataCalls.length).toBe(pageACallsBeforeSync);
    expect(pageB.setDataCalls.length).toBe(pageBCallsBeforeSync + 1);
    expect(pageB.setDataCalls[pageB.setDataCalls.length - 1]).toEqual({
      time: calibratedMs,
      isRelativeAccurate: true,
    });

    // 路由返回 pageA：pageB 卸载，pageA 重显立即同步校准后的两字段
    env.navigateBack();
    expect(pageA.setDataCalls.length).toBe(pageACallsBeforeSync + 1);
    expect(pageA.setDataCalls[pageA.setDataCalls.length - 1]).toEqual({
      time: calibratedMs,
      isRelativeAccurate: true,
    });

    brokenPage.triggerUnload();
    pageA.triggerUnload();
    expect(internal?.hasActiveTimer()).toBe(false);
    expect(env.getListenerCount('onAppShow')).toBe(0);
  });
});
