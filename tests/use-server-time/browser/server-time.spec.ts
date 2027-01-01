import type { BrowserContext, Page, TestInfo } from '@playwright/test';
import type { ClockSnapshot } from './clock-page.js';
import { expect, test } from './fixtures.js';

type ClockMode = 'calibrated' | 'missing' | 'failed';
const modes: ClockMode[] = ['calibrated', 'missing', 'failed'];

/** 创建真实页面，服务器场景包含一分钟偏移，其他场景无可用校时样本。 */
const openClock = async (context: BrowserContext, mode: ClockMode, host = '127.0.0.1'): Promise<Page> => {
  const page = await context.newPage();
  if (mode === 'failed') await page.route('**/favicon.ico?*', (route) => route.abort());
  await page.goto(`http://${host}:5187/?mode=${mode}`);
  await page.waitForLoadState('networkidle');
  await page.waitForFunction(() => typeof window.clockSnapshot === 'function');
  await expect.poll(async () => (await snapshot(page)).ticks).toBeGreaterThanOrEqual(2);
  expect((await snapshot(page)).accurate).toBe(mode === 'calibrated');
  return page;
};

/** 读取页面探针，返回真实参考时间、更新次数和恢复事件快照。 */
const snapshot = (page: Page): Promise<ClockSnapshot> => page.evaluate(() => window.clockSnapshot());

/** 在真实更新时刻检查校时精度，避免 HTTP 秒级精度与读取延迟叠加引起误报。 */
const assertTickAccurate = (state: ClockSnapshot, mode: ClockMode): number => {
  const latest = state.latestTick;
  if (!latest) throw new Error('未观察到真实时间更新');
  const errorMs = Math.abs(latest.time - latest.now - (mode === 'calibrated' ? 60_000 : 0));
  expect(errorMs).toBeLessThan(1500);
  return errorMs;
};

/** 切换到独立前台标签页，并确认目标页面真正隐藏而非仅失去焦点。 */
const hideClock = async (context: BrowserContext, page: Page): Promise<void> => {
  const foreground = await context.newPage();
  await foreground.goto('about:blank');
  await foreground.bringToFront();
  await expect.poll(async () => (await snapshot(page)).hidden).toBe(true);
};

/** 校验恢复事件瞬间的时间，并确认恢复后继续按秒推进；保存检查数据到报告。 */
const assertResumed = async (
  page: Page,
  mode: ClockMode,
  testInfo: TestInfo,
  label: string,
): Promise<{ resumeErrorMs: number; continuedErrorMs: number; resumedTicks: number; continuedTicks: number }> => {
  // 恢复时阻断新的校时响应，单独验证现有偏移量能立即纠正时间。
  if (mode === 'calibrated') await page.route('**/favicon.ico?*', (route) => route.abort());
  await page.bringToFront();
  // 解冻时 CDP 会重新建立执行上下文，等待接口可用后再读取事件快照。
  await page.waitForFunction(() => !document.hidden && typeof window.clockSnapshot === 'function');
  const resumed = await snapshot(page);
  const last = resumed.resumes.at(-1);
  expect(last, '恢复可见必须收到真实 visibilitychange 事件').toBeDefined();
  if (!last) throw new Error('缺少恢复事件快照');
  const offset = mode === 'calibrated' ? 60_000 : 0;
  const resumeErrorMs = Math.abs(last.time - last.now - offset);
  expect(resumeErrorMs, '恢复事件内就应追上时间').toBeLessThan(1500);
  expect(last.accurate).toBe(mode === 'calibrated');
  // 用自然时间等待至少两次更新，不推进虚拟时钟。
  await expect
    .poll(async () => (await snapshot(page)).ticks, { timeout: 5000 })
    .toBeGreaterThanOrEqual(resumed.ticks + 2);
  const continued = await snapshot(page);
  const continuedErrorMs = assertTickAccurate(continued, mode);
  console.log(
    `[browser-metric] ${label}/${mode}: resumeErrorMs=${resumeErrorMs}, continuedErrorMs=${continuedErrorMs}, resumedTicks=${resumed.ticks}, continuedTicks=${continued.ticks}, maxGapMs=${continued.maxGap}`,
  );
  await testInfo.attach(`${mode}-恢复检查`, {
    body: JSON.stringify({ resumed, continued }, undefined, 2),
    contentType: 'application/json',
  });
  return {
    resumeErrorMs,
    continuedErrorMs,
    resumedTicks: resumed.ticks,
    continuedTicks: continued.ticks,
  };
};

for (const mode of modes) {
  test(`${mode}：前台时间持续推进`, async ({ clockContext }) => {
    const page = await openClock(clockContext, mode);
    const before = await snapshot(page);
    await expect.poll(async () => (await snapshot(page)).time).toBeGreaterThan(before.time + 1000);
    const after = await snapshot(page);
    const tickErrorMs = assertTickAccurate(after, mode);
    console.log(
      `[browser-metric] foreground/${mode}: tickErrorMs=${tickErrorMs}, ticksBefore=${before.ticks}, ticksAfter=${after.ticks}`,
    );
  });

  test(`${mode}：后台完全冻结后切回立即恢复`, async ({ clockContext }, testInfo) => {
    const page = await openClock(clockContext, mode);
    await hideClock(clockContext, page);
    const session = await clockContext.newCDPSession(page);
    await session.send('Page.setWebLifecycleState', { state: 'frozen' });
    try {
      // 让浏览器暂停页面执行，而不是修改 time 或 Date.now 来模拟时间流逝。
      await new Promise((resolve) => setTimeout(resolve, 3500));
    } finally {
      await session.send('Page.setWebLifecycleState', { state: 'active' });
    }
    await assertResumed(page, mode, testInfo, 'frozen');
    expect((await snapshot(page)).maxGap, '必须观察到冻结期间没有按秒更新').toBeGreaterThanOrEqual(3000);
  });
}

test('真实后台六分钟节流后，服务器时间与客户端兜底均能立即恢复', async ({ clockContext }, testInfo) => {
  test.setTimeout(600_000);
  // 不同域名隔离存储，避免共享历史快照影响无偏移量场景。
  const calibrated = await openClock(clockContext, 'calibrated', 'localhost');
  const missing = await openClock(clockContext, 'missing');
  await hideClock(clockContext, missing);
  expect((await snapshot(calibrated)).hidden).toBe(true);
  // 保留浏览器默认节流策略，在后台安静等待六分钟，中途不操作测试页面。
  // 额外留十秒边界余量，确保五分钟阈值后的分钟调度有机会执行。
  await new Promise((resolve) => setTimeout(resolve, 370_000));
  for (const [page, mode] of [
    [calibrated, 'calibrated'],
    [missing, 'missing'],
  ] satisfies [Page, ClockMode][]) {
    const background = await snapshot(page);
    expect(background.hidden).toBe(true);
    const hiddenSince = background.hiddenSince;
    if (hiddenSince === undefined) throw new Error('缺少真实隐藏事件的起始时间');
    const early = background.backgroundSamples.filter((sample) => sample.now < hiddenSince + 60_000);
    const late = background.backgroundSamples.filter((sample) => sample.now > hiddenSince + 300_000);
    const minEarlyGap = early.reduce((min, sample) => Math.min(min, sample.gap), Number.POSITIVE_INFINITY);
    const maxLateGap = late.reduce((max, sample) => Math.max(max, sample.gap), 0);
    console.log(
      `[browser-metric] throttle-370s/${mode}: backgroundSamples=${background.backgroundSamples.length}, earlyCount=${early.length}, minEarlyGapMs=${minEarlyGap}, lateCount=${late.length}, maxLateGapMs=${maxLateGap}`,
    );
    expect(
      early.some((sample) => sample.gap < 5000),
      '后台早期必须仍有较频繁的更新',
    ).toBe(true);
    expect(
      late.some((sample) => sample.gap >= 30_000),
      '隐藏超过五分钟后必须观察到深度节流，排除前台延迟造成的假阳性',
    ).toBe(true);
    await testInfo.attach(`${mode}-后台检查`, { body: JSON.stringify(background), contentType: 'application/json' });
    await assertResumed(page, mode, testInfo, 'throttle-370s');
  }
});
