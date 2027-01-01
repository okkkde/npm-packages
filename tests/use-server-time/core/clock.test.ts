import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCoreClockBundle,
  createCoreServerTime,
  getCoreClockInternal,
} from '../../../packages/use-server-time/src/core/index.js';
import type {
  AutoSampleCandidate,
  LiveCalibrationEvent,
  MonotonicReading,
  ReferenceClock,
  TimerController,
} from '../../../packages/use-server-time/src/core/index.js';

interface ManualTimerEntry {
  id: number;
  callback: () => void;
  delayMs: number;
  active: boolean;
}

function createControllableTimers(startId = 1): {
  timers: TimerController;
  clearedIds: unknown[];
  scheduledCount: () => number;
  activeCount: () => number;
  triggerNext: () => boolean;
} {
  let nextId = startId;
  const entries = new Map<number, ManualTimerEntry>();
  const clearedIds: unknown[] = [];
  let totalScheduled = 0;

  return {
    timers: {
      setTimeout(callback: () => void, delayMs: number): unknown {
        const id = nextId;
        nextId += 1;
        totalScheduled += 1;
        entries.set(id, { id, callback, delayMs, active: true });
        return id;
      },
      clearTimeout(handle: unknown): void {
        clearedIds.push(handle);
        if (typeof handle === 'number') {
          const entry = entries.get(handle);
          if (entry !== undefined) {
            entry.active = false;
            entries.delete(handle);
          }
        }
      },
    },
    clearedIds,
    scheduledCount: () => totalScheduled,
    activeCount: () => entries.size,
    triggerNext(): boolean {
      const iterator = entries.values().next();
      if (iterator.done) {
        return false;
      }
      const entry = iterator.value;
      entries.delete(entry.id);
      if (!entry.active) {
        return false;
      }
      entry.active = false;
      entry.callback();
      return true;
    },
  };
}

function createControllableReferenceClock(
  initialWallMs: number,
  initialMonoOrigin?: number,
): {
  clock: ReferenceClock;
  setWallMs: (ms: number) => void;
  advanceWallMs: (deltaMs: number) => void;
  setMonotonic: (reader: (() => MonotonicReading | undefined) | undefined) => void;
  advanceBoth: (deltaMs: number) => void;
  advanceMonotonicOnly: (deltaMs: number) => void;
} {
  let wallMs = initialWallMs;
  let monoOrigin = initialMonoOrigin ?? initialWallMs;
  let monoNow = 1000;
  let customReader: (() => MonotonicReading | undefined) | undefined = () => ({
    origin: monoOrigin,
    now: monoNow,
  });

  const clock: ReferenceClock = {
    wallNow: () => wallMs,
    readMonotonic: () => (customReader !== undefined ? customReader() : undefined),
  };

  return {
    clock,
    setWallMs(ms: number) {
      wallMs = ms;
    },
    advanceWallMs(deltaMs: number) {
      wallMs += deltaMs;
    },
    setMonotonic(reader: (() => MonotonicReading | undefined) | undefined) {
      customReader = reader;
    },
    advanceBoth(deltaMs: number) {
      wallMs += deltaMs;
      monoNow += deltaMs;
    },
    advanceMonotonicOnly(deltaMs: number) {
      monoNow += deltaMs;
    },
  };
}

describe('核心时钟状态机、订阅与参考时钟（2.1）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-14T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('无订阅时读时钟或手动校时零定时器，默认实例不暴露 dispose', () => {
    const ref = createControllableReferenceClock(1_760_400_000_000);
    const manualTimers = createControllableTimers();
    const { publicClock, disposableClock, internal } = createCoreClockBundle({
      referenceClock: ref.clock,
      timers: manualTimers.timers,
    });

    expect('dispose' in publicClock).toBe(false);
    expect(typeof disposableClock.dispose).toBe('function');

    expect(publicClock.now()).toBe(1_760_400_000_000);
    const snap1 = publicClock.getSnapshot();
    expect(Object.isFrozen(snap1)).toBe(true);
    expect(snap1).toEqual({ time: 1_760_400_000_000, isRelativeAccurate: false });

    // 时间推进但无订阅，getSnapshot 保持最近发布引用，now() 实时重算
    ref.advanceBoth(5000);
    expect(publicClock.now()).toBe(1_760_400_005_000);
    expect(publicClock.getSnapshot()).toBe(snap1);

    // 手动校时立即发布新冻结快照，但无订阅时不启动定时器
    expect(publicClock.syncByTimestamp(1_760_400_065_000)).toBe(true);
    const snap2 = publicClock.getSnapshot();
    expect(snap2).not.toBe(snap1);
    expect(Object.isFrozen(snap2)).toBe(true);
    expect(snap2).toEqual({ time: 1_760_400_065_000, isRelativeAccurate: true });

    // 相同内容再次校时返回 true 且保持原快照引用不变
    expect(publicClock.syncByTimestamp(1_760_400_065_000)).toBe(true);
    expect(publicClock.getSnapshot()).toBe(snap2);

    expect(manualTimers.scheduledCount()).toBe(0);
    expect(manualTimers.activeCount()).toBe(0);
    expect(internal.hasActiveTimer()).toBe(false);
  });

  it('首订追时立即刷新快照并启表，次订共享单定时器且末退清零', () => {
    const ref = createControllableReferenceClock(1_760_400_000_000);
    const manualTimers = createControllableTimers();
    const { publicClock, internal } = createCoreClockBundle({
      referenceClock: ref.clock,
      timers: manualTimers.timers,
    });

    const initialSnap = publicClock.getSnapshot();
    expect(initialSnap.time).toBe(1_760_400_000_000);

    // 经过 15 秒无订阅
    ref.advanceBoth(15_000);
    expect(publicClock.getSnapshot()).toBe(initialSnap);

    const listener1 = vi.fn();
    const listener2 = vi.fn();

    const unsub1 = publicClock.subscribe(listener1);
    // 首订立即追时更新快照，不触发同步回调，并启动唯一定时器
    const afterFirstSub = publicClock.getSnapshot();
    expect(afterFirstSub).not.toBe(initialSnap);
    expect(afterFirstSub.time).toBe(1_760_400_015_000);
    expect(listener1).toHaveBeenCalledTimes(0);
    expect(manualTimers.activeCount()).toBe(1);

    // 第二个订阅共享同一个定时器，不重复调度
    const unsub2 = publicClock.subscribe(listener2);
    expect(manualTimers.activeCount()).toBe(1);
    expect(manualTimers.scheduledCount()).toBe(1);

    // 触发一次 tick
    ref.advanceBoth(1000);
    expect(manualTimers.triggerNext()).toBe(true);
    expect(listener1).toHaveBeenCalledTimes(1);
    expect(listener2).toHaveBeenCalledTimes(1);
    expect(publicClock.getSnapshot().time).toBe(1_760_400_016_000);
    expect(manualTimers.activeCount()).toBe(1);

    // 释放第一份，第二份仍在运行
    unsub1();
    expect(manualTimers.activeCount()).toBe(1);
    ref.advanceBoth(1000);
    expect(manualTimers.triggerNext()).toBe(true);
    expect(listener1).toHaveBeenCalledTimes(1);
    expect(listener2).toHaveBeenCalledTimes(2);

    // 末次退订后定时器立即归零
    unsub2();
    expect(manualTimers.activeCount()).toBe(0);
    expect(internal.hasActiveTimer()).toBe(false);
    expect(internal.getSubscriberCount()).toBe(0);
  });

  it('同一函数订阅两次具有独立幂等释放句柄', () => {
    const ref = createControllableReferenceClock(1_760_400_000_000);
    const manualTimers = createControllableTimers();
    const { publicClock } = createCoreClockBundle({
      referenceClock: ref.clock,
      timers: manualTimers.timers,
    });

    const sharedListener = vi.fn();
    const unsubA = publicClock.subscribe(sharedListener);
    const unsubB = publicClock.subscribe(sharedListener);

    ref.advanceBoth(1000);
    manualTimers.triggerNext();
    expect(sharedListener).toHaveBeenCalledTimes(2);

    // 多次释放 unsubA 仅释放 A，不影响 B
    unsubA();
    unsubA();
    unsubA();
    expect(manualTimers.activeCount()).toBe(1);

    ref.advanceBoth(1000);
    manualTimers.triggerNext();
    expect(sharedListener).toHaveBeenCalledTimes(3);

    unsubB();
    unsubB();
    expect(manualTimers.activeCount()).toBe(0);
  });

  it('正确处理定时器句柄 0，不误判为无定时器且能精确 clearTimeout(0)', () => {
    const ref = createControllableReferenceClock(1_760_400_000_000);
    const manualTimers = createControllableTimers(0);
    const { publicClock, internal } = createCoreClockBundle({
      referenceClock: ref.clock,
      timers: manualTimers.timers,
    });

    const unsub1 = publicClock.subscribe(() => {});
    expect(internal.hasActiveTimer()).toBe(true);
    expect(manualTimers.activeCount()).toBe(1);

    // 第二个订阅不会误判句柄 0 为空而新建定时器
    const unsub2 = publicClock.subscribe(() => {});
    expect(manualTimers.scheduledCount()).toBe(1);

    // 校时重启定时器时，必须准确清理句柄 0
    expect(publicClock.syncByTimestamp(1_760_400_010_000)).toBe(true);
    expect(manualTimers.clearedIds).toContain(0);
    expect(manualTimers.activeCount()).toBe(1);

    unsub1();
    unsub2();
    expect(manualTimers.activeCount()).toBe(0);
    expect(internal.hasActiveTimer()).toBe(false);
  });

  it('通知中支持退订其他订阅者、退订全部订阅者、异常隔离与重入校时', () => {
    const ref = createControllableReferenceClock(1_760_400_000_000);
    const manualTimers = createControllableTimers();
    const { publicClock } = createCoreClockBundle({
      referenceClock: ref.clock,
      timers: manualTimers.timers,
    });

    const observedByC: number[] = [];
    let unsubB: () => void = () => {};
    let reentrantTriggered = false;

    const unsubA = publicClock.subscribe(() => {
      unsubB();
      throw new Error('subscriber A boom');
    });

    const listenerB = vi.fn();
    unsubB = publicClock.subscribe(listenerB);

    const unsubC = publicClock.subscribe(() => {
      observedByC.push(publicClock.getSnapshot().time);
      if (!reentrantTriggered) {
        reentrantTriggered = true;
        publicClock.syncByTimestamp(1_760_400_500_000);
      }
    });

    // 校时触发通知：A 退订 B 并抛错，B 不应被调用，C 收到后重入校时到 500_000
    expect(publicClock.syncByTimestamp(1_760_400_100_000)).toBe(true);
    expect(listenerB).toHaveBeenCalledTimes(0);
    expect(observedByC).toEqual([1_760_400_100_000, 1_760_400_500_000]);
    expect(publicClock.getSnapshot().time).toBe(1_760_400_500_000);
    expect(manualTimers.activeCount()).toBe(1);

    // 验证通知中新增订阅不会在当轮重复收到已发布快照，但会收到后续变化
    const addedDuringNotify = vi.fn();
    let unsubAdded: () => void = () => {};
    let addedOnce = false;
    const unsubSpawner = publicClock.subscribe(() => {
      if (!addedOnce) {
        addedOnce = true;
        unsubAdded = publicClock.subscribe(addedDuringNotify);
      }
    });
    expect(publicClock.syncByTimestamp(1_760_400_600_000)).toBe(true);
    expect(addedDuringNotify).toHaveBeenCalledTimes(0);
    expect(publicClock.syncByTimestamp(1_760_400_700_000)).toBe(true);
    expect(addedDuringNotify).toHaveBeenCalledTimes(1);

    // 验证 tick 回调中清空全部订阅后不残留定时器
    unsubA();
    unsubC();
    unsubSpawner();
    unsubAdded();
    expect(manualTimers.activeCount()).toBe(0);

    let unsubSelf: () => void = () => {};
    unsubSelf = publicClock.subscribe(() => {
      unsubSelf();
    });
    expect(manualTimers.activeCount()).toBe(1);
    ref.advanceBoth(1000);
    manualTimers.triggerNext();
    expect(manualTimers.activeCount()).toBe(0);
  });

  it('迟到定时器按最新参考读数一步追上，不累计漏掉的秒数', () => {
    const ref = createControllableReferenceClock(1_760_400_000_000);
    const manualTimers = createControllableTimers();
    const { publicClock } = createCoreClockBundle({
      referenceClock: ref.clock,
      timers: manualTimers.timers,
    });

    publicClock.syncByTimestamp(1_760_400_060_000);
    const updates: number[] = [];
    const unsub = publicClock.subscribe(() => {
      updates.push(publicClock.getSnapshot().time);
    });

    // 模拟后台冻结 30 分钟后仅触发一次延迟 tick
    ref.advanceBoth(30 * 60 * 1000);
    manualTimers.triggerNext();
    expect(updates).toEqual([1_760_400_060_000 + 30 * 60 * 1000]);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);

    unsub();
  });

  it('优先使用单调时钟免疫本地时钟跳变，单调失效或倒退在下次发布作废旧锚点且不触发校准回调', () => {
    const ref = createControllableReferenceClock(1_760_400_000_000);
    const manualTimers = createControllableTimers();
    const { publicClock, internal } = createCoreClockBundle({
      referenceClock: ref.clock,
      timers: manualTimers.timers,
    });

    const calibrationEvents: LiveCalibrationEvent[] = [];
    internal.onLiveCalibrated((event) => {
      calibrationEvents.push(event);
    });

    // 校准：服务器比参考快 60 秒
    expect(publicClock.syncByTimestamp(1_760_400_060_000)).toBe(true);
    expect(calibrationEvents).toHaveLength(1);
    expect(internal.isMonotonicActive()).toBe(true);

    // 本地系统时间大幅跳变 +1 小时，单调时钟只推进 2 秒 -> 仍按单调推算
    ref.advanceWallMs(3_600_000);
    ref.advanceMonotonicOnly(2000);
    expect(publicClock.now()).toBe(1_760_400_062_000);

    const unsub = publicClock.subscribe(() => {});
    expect(publicClock.getSnapshot()).toEqual({ time: 1_760_400_062_000, isRelativeAccurate: true });

    // 场景 1：单调时钟倒退（从 3000 倒退到 2500）
    const origin = 1_760_400_000_000;
    ref.setMonotonic(() => ({ origin, now: 2500 }));
    // now() 立即安全回退本地时间，且尚未发布不改快照
    expect(publicClock.now()).toBe(1_760_403_600_000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);

    // 到达下一发布点（tick）：作废旧锚点、回退本地时间、isRelativeAccurate 降为 false，且不触发 onLiveCalibrated
    ref.advanceWallMs(1000);
    manualTimers.triggerNext();
    expect(publicClock.getSnapshot()).toEqual({ time: 1_760_403_601_000, isRelativeAccurate: false });
    expect(internal.getOffset()).toBeUndefined();
    expect(internal.hasLiveCalibration()).toBe(false);
    expect(calibrationEvents).toHaveLength(1);

    // 场景 2：重新校准后，单调时钟返回 NaN -> 下次发布降级
    let monoTick = 5000;
    ref.setMonotonic(() => ({ origin, now: monoTick }));
    expect(publicClock.syncByTimestamp(1_760_403_700_000)).toBe(true);
    expect(calibrationEvents).toHaveLength(2);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);

    monoTick = Number.NaN;
    ref.advanceWallMs(1000);
    manualTimers.triggerNext();
    expect(publicClock.getSnapshot()).toEqual({ time: 1_760_403_602_000, isRelativeAccurate: false });
    expect(calibrationEvents).toHaveLength(2);

    // 场景 3：重新校准后，单调时钟抛错 -> 下次发布降级
    ref.setMonotonic(() => ({ origin, now: 6000 }));
    expect(publicClock.syncByTimestamp(1_760_403_800_000)).toBe(true);
    expect(calibrationEvents).toHaveLength(3);

    ref.setMonotonic(() => {
      throw new Error('performance.now broken');
    });
    ref.advanceWallMs(1000);
    manualTimers.triggerNext();
    expect(publicClock.getSnapshot()).toEqual({ time: 1_760_403_603_000, isRelativeAccurate: false });
    expect(calibrationEvents).toHaveLength(3);

    unsub();
  });

  it('切换参考时钟源时保持已有估值连续，且无 timeOrigin 时锁定回退原点', () => {
    // 验证默认参考时钟优先读取 timing.navigationStart（无 timeOrigin 时）
    let navPerfNow = 200;
    vi.stubGlobal('performance', {
      timing: { navigationStart: 1_760_400_000_000 },
      now: () => navPerfNow,
    });
    const navClock = createCoreServerTime();
    expect(navClock.syncByTimestamp(1_760_400_010_200)).toBe(true);
    navPerfNow = 1200;
    expect(navClock.now()).toBe(1_760_400_011_200);
    navClock.dispose();

    // 验证默认参考时钟在无 timeOrigin / 无 timing 时锁定 fallback origin，不受系统时钟拨动影响
    let fakePerfNow = 500;
    vi.stubGlobal('performance', {
      now: () => fakePerfNow,
    });

    const clockFromGlobal = createCoreServerTime();
    const t0 = Date.now();
    expect(clockFromGlobal.syncByTimestamp(t0 + 30_000)).toBe(true);

    // 拨动本地系统时钟 +10 分钟，单调时钟仅推进 2000ms
    vi.setSystemTime(t0 + 600_000);
    fakePerfNow = 2500;
    expect(clockFromGlobal.now()).toBe(t0 + 32_000);
    clockFromGlobal.dispose();

    // 验证 switchReferenceClock 保持已有估值连续
    const refA = createControllableReferenceClock(1_760_400_000_000, 1_760_400_000_000);
    const { publicClock, internal } = createCoreClockBundle({ referenceClock: refA.clock });
    expect(publicClock.syncByTimestamp(1_760_400_050_000)).toBe(true);
    refA.advanceBoth(2500);
    const estimateBeforeSwitch = publicClock.now();
    expect(estimateBeforeSwitch).toBe(1_760_400_052_500);

    // 切换到时间原点完全不同的新参考时钟
    const refB = createControllableReferenceClock(1_760_500_000_000, 1_760_500_000_000);
    internal.switchReferenceClock(refB.clock);
    expect(publicClock.now()).toBe(estimateBeforeSwitch);
    refB.advanceBoth(1000);
    expect(publicClock.now()).toBe(estimateBeforeSwitch + 1000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);
  });

  it('独立实例 dispose() 幂等、仅释放自身资源并触发注册的 disposers，不影响其他实例', () => {
    const ref = createControllableReferenceClock(1_760_400_000_000);
    const timersA = createControllableTimers();
    const timersB = createControllableTimers();

    const clockA = createCoreServerTime({ referenceClock: ref.clock, timers: timersA.timers });
    const clockB = createCoreServerTime({ referenceClock: ref.clock, timers: timersB.timers });
    const internalA = getCoreClockInternal(clockA);
    expect(internalA).toBeDefined();

    const disposerSpy = vi.fn();
    internalA?.registerDisposer(disposerSpy);

    const listenerA = vi.fn();
    const listenerB = vi.fn();
    clockA.subscribe(listenerA);
    clockB.subscribe(listenerB);
    expect(timersA.activeCount()).toBe(1);
    expect(timersB.activeCount()).toBe(1);

    clockA.dispose();
    clockA.dispose();

    expect(disposerSpy).toHaveBeenCalledTimes(1);
    expect(timersA.activeCount()).toBe(0);
    expect(timersB.activeCount()).toBe(1);

    // 销毁后再次 subscribe 和 sync 均无副作用、不启表
    const noopUnsub = clockA.subscribe(listenerA);
    noopUnsub();
    expect(timersA.activeCount()).toBe(0);
    expect(clockA.syncByTimestamp(1_760_400_099_000)).toBe(false);

    // 实例 B 正常推进
    ref.advanceBoth(1000);
    timersB.triggerNext();
    expect(listenerA).toHaveBeenCalledTimes(0);
    expect(listenerB).toHaveBeenCalledTimes(1);

    clockB.dispose();
    expect(timersB.activeCount()).toBe(0);
  });

  it('内部缓存偏移与自动样本乱序保护语义严格生效', () => {
    const ref = createControllableReferenceClock(1_760_400_000_000);
    const { publicClock, internal } = createCoreClockBundle({ referenceClock: ref.clock });

    // 允许显式 0 与负偏移缓存恢复，不提升 isRelativeAccurate
    expect(internal.applyCachedOffset(0)).toBe(true);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
    expect(internal.hasLiveCalibration()).toBe(false);

    expect(internal.applyCachedOffset(-5000)).toBe(true);
    expect(publicClock.now()).toBe(1_760_399_996_000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);

    const binding = internal.createAutoSampleBinding();
    expect(internal.getCalibrationSeq()).toBe(0);
    const requests = Array.from({ length: 3 }, () => internal.beginAutoRequest(binding));
    expect(requests).not.toContain(undefined);

    // 在途期间发生一次主动实时样本。
    ref.advanceBoth(500);
    expect(publicClock.syncByTimestamp(1_760_400_010_000)).toBe(true);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);

    expect(internal.applyCachedOffset(999_999)).toBe(false);
    expect(publicClock.now()).toBe(1_760_400_010_000);

    const arrival = internal.observeAutoSample(binding, requests[0]);
    expect(arrival?.commit({ kind: 'timestamp', timestampMs: 1_760_400_001_000 })).toBe(false);
    expect(publicClock.now()).toBe(1_760_400_010_000);

    ref.advanceBoth(499);
    const future = internal.observeAutoSample(binding, requests[1]);
    const newer = internal.observeAutoSample(binding, requests[2]);
    if (future === undefined || newer === undefined) throw new Error('应能观测两份在途响应');
    const candidate = { kind: 'timestamp', timestampMs: 1_760_400_020_000 } satisfies AutoSampleCandidate;
    expect(future.commit(candidate, { sampleReferenceMs: future.referenceMs + 1 })).toBe(false);
    expect(newer.commit(candidate, { sampleReferenceMs: newer.referenceMs })).toBe(false);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(publicClock.now()).toBe(1_760_400_010_499);

    ref.advanceBoth(30_000 - 499);
    const freshRequest = internal.beginAutoRequest(binding);
    const fresh = internal.observeAutoSample(binding, freshRequest);
    if (freshRequest === undefined || fresh === undefined) throw new Error('应能观测保护截止后的新请求');
    expect(fresh.commit(candidate, { sampleReferenceMs: fresh.referenceMs })).toBe(true);
    expect(publicClock.now()).toBe(1_760_400_020_000);
  });
});
