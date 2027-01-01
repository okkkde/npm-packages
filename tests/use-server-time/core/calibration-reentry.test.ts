import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCoreClockBundle } from '../../../packages/use-server-time/src/core/index.js';
import type {
  LiveCalibrationEvent,
  ReferenceClock,
  ServerTimeSnapshot,
  TimerController,
} from '../../../packages/use-server-time/src/core/index.js';

const base = Date.UTC(2026, 5, 15, 12);

function setup(referenceClock: ReferenceClock = { wallNow: Date.now }) {
  const bundle = createCoreClockBundle({ referenceClock });
  const { publicClock: clock } = bundle;
  const seen: number[] = [];
  const stop = clock.subscribe(() => seen.push(clock.getSnapshot().time - base));
  return { ...bundle, clock, seen, stop };
}

describe('校时提交与同步重入', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(base);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([9000, 3000])('S9 内部监听嵌套主动校时 +%i 后，自动样本不能再覆盖快照或重排节拍', (delta) => {
    const { clock, internal, seen, stop } = setup();
    const observations: unknown[] = [];
    const accepted: boolean[] = [];
    const tail = vi.fn();
    internal.onLiveCalibrated(() => {
      const snap = clock.getSnapshot();
      observations.push([clock.now() - base, snap.time - base, snap.isRelativeAccurate, Object.isFrozen(snap)]);
      if (observations.length === 1) {
        accepted.push(clock.syncByTimestamp(base + delta));
        vi.advanceTimersByTime(250);
      }
    });
    internal.onLiveCalibrated(tail);

    const binding = internal.createAutoSampleBinding();
    expect(internal.observeAutoSample(binding)?.commit({ kind: 'date', timestampMs: base + 5000 })).toBe(true);
    expect(accepted).toEqual([true]);
    expect(clock.getSnapshot()).toEqual({ time: base + delta, isRelativeAccurate: true });
    expect(clock.now()).toBe(base + delta + 250);
    expect(observations).toEqual([
      [5000, 5000, true, true],
      [delta, delta, true, true],
    ]);
    expect(internal.getOffset()).toBe(delta);
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(tail).toHaveBeenCalledTimes(1);
    expect(tail).toHaveBeenCalledWith(expect.objectContaining({ calibrationSeq: 2, offsetMs: delta }));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(749);
    expect(seen).toEqual([5000, delta]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual([5000, delta, delta + 1000]);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S10 订阅者重入后只派发新事件，按内层提交时刻再过一秒触发', () => {
    const { clock, internal, seen, stop } = setup();
    const events: number[] = [];
    internal.onLiveCalibrated((event) => events.push(event.offsetMs));
    const once = clock.subscribe(() => {
      once();
      vi.advanceTimersByTime(100);
      clock.syncByTimestamp(Date.now() + 9000);
      vi.advanceTimersByTime(300);
    });

    expect(clock.syncByTimestamp(base + 5000)).toBe(true);
    expect(events).toEqual([9000]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(699);
    expect(seen).toEqual([5000, 9100]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual([5000, 9100, 10100]);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S6 同值重入保留快照和未完成的偏移变化，推进参考读数后分别按内容和偏移去重', () => {
    const { clock, internal, seen, stop } = setup();
    const events: LiveCalibrationEvent[] = [];
    internal.onLiveCalibrated((event) => events.push(event));
    const before: ServerTimeSnapshot[] = [];
    const accepted: boolean[] = [];
    const once = clock.subscribe(() => {
      once();
      before.push(clock.getSnapshot());
      accepted.push(clock.syncByTimestamp(base + 5000));
    });
    expect(clock.syncByTimestamp(base + 5000)).toBe(true);
    expect(accepted).toEqual([true]);
    expect(clock.getSnapshot()).toBe(before[0]);
    expect(seen).toEqual([5000]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ calibrationSeq: 2, offsetChangeSeq: 1, offsetChanged: false });
    vi.advanceTimersByTime(250);
    expect(clock.syncByTimestamp(Date.now() + 5000)).toBe(true);
    const moved = clock.getSnapshot();
    expect(events[1]).toMatchObject({ calibrationSeq: 3, offsetChangeSeq: 1, offsetChanged: false });
    vi.advanceTimersByTime(100);
    expect(clock.syncByTimestamp(moved.time)).toBe(true);
    expect(clock.getSnapshot()).toBe(moved);
    expect(events[2]).toMatchObject({ calibrationSeq: 4, offsetChangeSeq: 4, offsetChanged: true, offsetMs: 4900 });
    expect(internal.getOffsetChangeSeq()).toBe(4);
    expect(seen).toEqual([5000, 5250]);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S9 偏移从 A 到 B 再回到 A 仍区分三次采纳，后续监听只见最后一次', () => {
    const { clock, internal, seen, stop } = setup();
    const tail = vi.fn();
    internal.onLiveCalibrated(() => {
      const seq = internal.getCalibrationSeq();
      if (seq < 3) clock.syncByTimestamp(base + (seq === 1 ? 9000 : 5000));
    });
    internal.onLiveCalibrated(tail);
    expect(clock.syncByTimestamp(base + 5000)).toBe(true);
    expect(seen).toEqual([5000, 9000, 5000]);
    expect(tail).toHaveBeenCalledTimes(1);
    expect(tail).toHaveBeenCalledWith(
      expect.objectContaining({ calibrationSeq: 3, offsetChangeSeq: 3, offsetMs: 5000 }),
    );
    expect(clock.now()).toBe(clock.getSnapshot().time);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S10 在通知和内部事件中重挂同一监听，旧事件不得派给新登记', () => {
    const { clock, internal, stop } = setup();
    const replaced = vi.fn();
    const added = vi.fn();
    const once = clock.subscribe(() => {
      once();
      internal.onLiveCalibrated(added);
    });
    const first = internal.onLiveCalibrated(() => {
      first();
      remove();
      internal.onLiveCalibrated(replaced);
    });
    const remove = internal.onLiveCalibrated(replaced);
    expect(clock.syncByTimestamp(base + 5000)).toBe(true);
    expect(replaced).not.toHaveBeenCalled();
    expect(added).not.toHaveBeenCalled();
    expect(clock.syncByTimestamp(base + 9000)).toBe(true);
    expect(replaced).toHaveBeenCalledTimes(1);
    expect(added).toHaveBeenCalledTimes(1);
    stop();
  });

  it('S10 末退重订后不通知新订阅者旧快照，不延后新计时器', () => {
    const { clock, internal, stop } = setup();
    const next = vi.fn();
    let release = stop;
    internal.onLiveCalibrated(() => {
      stop();
      vi.advanceTimersByTime(100);
      release = clock.subscribe(next);
      vi.advanceTimersByTime(300);
    });
    expect(clock.syncByTimestamp(base + 5000)).toBe(true);
    expect(clock.getSnapshot().time).toBe(base + 5100);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(699);
    expect(next).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(clock.getSnapshot().time).toBe(base + 6100);
    release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S10 内部监听销毁实例后停止派发，已采纳样本仍返回成功', () => {
    const { clock, disposableClock, internal, seen } = setup();
    const tail = vi.fn();
    internal.onLiveCalibrated(disposableClock.dispose);
    internal.onLiveCalibrated(tail);
    expect(clock.syncByTimestamp(base + 5000)).toBe(true);
    expect(tail).not.toHaveBeenCalled();
    expect(seen).toEqual([5000]);
    expect(clock.syncByTimestamp(base + 9000)).toBe(false);
    expect(internal.getOffsetChangeSeq()).toBeUndefined();
    expect(internal.getSubscriberCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S11 事件内单调时钟失效后作废偏移变化，旧提交不得恢复可信状态', () => {
    let now = 0;
    const { clock, internal, seen, stop } = setup({ wallNow: Date.now, readMonotonic: () => ({ origin: base, now }) });
    const tail = vi.fn();
    internal.onLiveCalibrated(() => {
      now = Number.NaN;
      internal.refreshNow();
    });
    internal.onLiveCalibrated(tail);
    expect(clock.syncByTimestamp(base + 5000)).toBe(true);
    expect(clock.getSnapshot()).toEqual({ time: base, isRelativeAccurate: false });
    expect(tail).not.toHaveBeenCalled();
    expect(seen).toEqual([5000, 0]);
    expect(internal.getOffsetChangeSeq()).toBeUndefined();
    expect(internal.hasLiveCalibration()).toBe(false);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S13 缓存读钟期间采纳实时样本，旧缓存不得覆盖实时锚点或节拍', () => {
    const read = vi.fn(() => ({ origin: base, now: Date.now() - base }));
    const { clock, internal, seen, stop } = setup({ wallNow: Date.now, readMonotonic: read });
    read.mockImplementationOnce(() => {
      clock.syncByTimestamp(base + 9000);
      vi.advanceTimersByTime(250);
      return { origin: base, now: 0 };
    });
    expect(internal.applyCachedOffset(4000, () => true)).toBe(false);
    expect(clock.getSnapshot()).toEqual({ time: base + 9000, isRelativeAccurate: true });
    expect(clock.now()).toBe(base + 9250);
    expect(internal.getOffset()).toBe(9000);
    expect(internal.getLastLiveSampleReference()).toBe(base);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(internal.getOffsetChangeSeq()).toBe(1);
    vi.advanceTimersByTime(749);
    expect(seen).toEqual([9000]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual([9000, 10000]);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S13 缓存读钟期间实时样本已采纳又失效，仍按采纳序号拒绝旧缓存', () => {
    let now = 0;
    const read = vi.fn(() => ({ origin: base, now }));
    const { clock, internal, seen, stop } = setup({ wallNow: Date.now, readMonotonic: read });
    read.mockImplementationOnce(() => {
      clock.syncByTimestamp(base + 9000);
      now = Number.NaN;
      internal.refreshNow();
      return { origin: base, now: 0 };
    });
    expect(internal.applyCachedOffset(4000)).toBe(false);
    expect(clock.getSnapshot()).toEqual({ time: base, isRelativeAccurate: false });
    expect(internal.hasLiveCalibration()).toBe(false);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(internal.getOffset()).toBeUndefined();
    expect(seen).toEqual([9000, 0]);
    stop();
  });

  it('S13 失效激活在读钟前拒绝，读钟中换代时只保留新代恢复值', () => {
    const wallNow = vi.fn(Date.now);
    const { clock, internal, seen, stop } = setup({ wallNow });
    let active = 1;
    wallNow.mockClear();
    expect(internal.applyCachedOffset(4000, () => active === 0)).toBe(false);
    expect(wallNow).not.toHaveBeenCalled();
    const restored: boolean[] = [];
    wallNow.mockImplementationOnce(() => {
      active = 2;
      restored.push(internal.applyCachedOffset(2000, () => active === 2));
      return base;
    });
    expect(internal.applyCachedOffset(4000, () => active === 1)).toBe(false);
    expect(restored).toEqual([true]);
    expect(seen).toEqual([2000]);
    expect(clock.getSnapshot()).toEqual({ time: base + 2000, isRelativeAccurate: false });
    expect(internal.getOffset()).toBe(2000);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(internal.hasLiveCalibration()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S13 读钟中销毁使缓存失效，保留原快照且不再调度', () => {
    const wallNow = vi.fn(Date.now);
    const { clock, disposableClock, internal, seen } = setup({ wallNow });
    const snapshot = clock.getSnapshot();
    wallNow.mockImplementationOnce(() => {
      disposableClock.dispose();
      return base;
    });
    expect(internal.applyCachedOffset(4000)).toBe(false);
    expect(clock.getSnapshot()).toBe(snapshot);
    expect(internal.getOffset()).toBeUndefined();
    expect(seen).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S13 仅恢复缓存后首次实时采纳同偏移，提升可信且不产生新偏移变化', () => {
    const { clock, internal, seen, stop } = setup();
    const event = vi.fn();
    internal.onLiveCalibrated(event);
    expect(internal.applyCachedOffset(4000, () => true)).toBe(true);
    expect(clock.getSnapshot()).toEqual({ time: base + 4000, isRelativeAccurate: false });
    expect(event).not.toHaveBeenCalled();
    expect(clock.syncByTimestamp(base + 4000)).toBe(true);
    expect(clock.getSnapshot()).toEqual({ time: base + 4000, isRelativeAccurate: true });
    expect(seen).toEqual([4000, 4000]);
    expect(event).toHaveBeenCalledWith(expect.objectContaining({ calibrationSeq: 1, offsetChanged: false }));
    expect(internal.getOffsetChangeSeq()).toBeUndefined();
    stop();
  });

  it('S10 定时器登记返回前重入校时，清理过期句柄，旧回调不能影响新节拍', () => {
    const active = new Set<number>();
    const registered: (() => void)[] = [];
    let reenter: (() => void) | undefined;
    const timers: TimerController = {
      setTimeout(callback) {
        const id = registered.push(callback) - 1;
        active.add(id);
        const run = reenter;
        reenter = undefined;
        run?.();
        return id;
      },
      clearTimeout(handle) {
        if (typeof handle === 'number') active.delete(handle);
      },
    };
    const { publicClock: clock, internal } = createCoreClockBundle({ referenceClock: { wallNow: Date.now }, timers });
    const stop = clock.subscribe(() => {});
    reenter = () => clock.syncByTimestamp(base + 9000);
    expect(clock.syncByTimestamp(base + 5000)).toBe(true);
    expect([...active]).toEqual([2]);
    const current = clock.getSnapshot();
    expect(current.time).toBe(base + 9000);
    vi.advanceTimersByTime(100);
    registered[0]?.();
    registered[1]?.();
    expect(clock.getSnapshot()).toBe(current);
    expect(registered).toHaveLength(3);
    expect(internal.hasActiveTimer()).toBe(true);
    stop();
    expect(active.size).toBe(0);
  });
});
