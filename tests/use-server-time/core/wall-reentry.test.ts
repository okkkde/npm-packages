import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCoreClockBundle } from '../../../packages/use-server-time/src/core/index.js';
import type { ServerTimeSnapshot } from '../../../packages/use-server-time/src/core/index.js';

const base = Date.UTC(2026, 5, 15, 12);

function setup() {
  const wallNow = vi.fn(Date.now);
  const { publicClock: clock, internal } = createCoreClockBundle({ referenceClock: { wallNow } });
  const seen: number[] = [];
  const notify = () => seen.push(clock.getSnapshot().time - base);
  const accepted: boolean[] = [];
  const committed: ServerTimeSnapshot[] = [];
  function arm() {
    wallNow.mockImplementationOnce(() => {
      const old = Date.now();
      accepted.push(clock.syncByTimestamp(old + 9000));
      committed.push(clock.getSnapshot());
      return old;
    });
  }
  function verify(delta: number) {
    expect(accepted).toEqual([true]);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(internal.getOffset()).toBe(9000);
    expect(internal.hasLiveCalibration()).toBe(true);
    expect(clock.now()).toBe(base + delta);
    expect(clock.getSnapshot()).toBe(committed[0]);
    expect(clock.getSnapshot()).toEqual({ time: base + delta, isRelativeAccurate: true });
    expect(Object.isFrozen(clock.getSnapshot())).toBe(true);
  }
  return { clock, internal, arm, verify, seen, notify };
}

describe('无偏移时读取本地时钟期间同步校准', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(base);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('S6 首次 getSnapshot 保留读取中采纳的冻结快照', () => {
    const { clock, arm, verify } = setup();
    arm();
    const first = clock.getSnapshot();
    expect(first.time).toBe(base + 9000);
    verify(9000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S6 now 即时读取使用内层实时值，下一次按经过时间推进', () => {
    const { clock, arm, verify } = setup();
    arm();
    expect(clock.now()).toBe(base + 9000);
    verify(9000);
    vi.advanceTimersByTime(125);
    expect(clock.now()).toBe(base + 9125);
    expect(clock.getSnapshot().time).toBe(base + 9000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['首订', '主动追时', '自然节拍'])('S10 %s 不覆盖内层快照，不重排已建立的截止点', (mode) => {
    const { clock, internal, arm, verify, seen, notify } = setup();
    if (mode === '首订') arm();
    const stop = clock.subscribe(notify);
    const elapsed = mode === '自然节拍' ? 1000 : 0;
    const expected = 9000 + elapsed;
    const updates = mode === '首订' ? [] : [expected];
    const scheduled = vi.spyOn(globalThis, 'setTimeout');
    try {
      if (mode !== '首订') {
        arm();
        if (mode === '主动追时') internal.refreshNow({ restartTicker: true });
        else vi.advanceTimersByTime(elapsed);
      }
      verify(expected);
      expect(seen).toEqual(updates);
      expect(scheduled).toHaveBeenCalledTimes(mode === '首订' ? 0 : 1);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(999);
      expect(seen).toEqual(updates);
      vi.advanceTimersByTime(1);
      expect(seen).toEqual([...updates, expected + 1000]);
      expect(clock.syncByTimestamp(base + 3000)).toBe(true);
      expect(clock.now()).toBe(base + 3000);
      expect(clock.getSnapshot().time).toBe(base + 3000);
      expect(seen).toEqual([...updates, expected + 1000, 3000]);
    } finally {
      scheduled.mockRestore();
      stop();
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});
