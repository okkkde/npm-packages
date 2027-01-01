import { DEFAULT_TICK_INTERVAL_MS, isObjectRecord, isValidTimestampMs } from './guards.js';
import { extractDateHeader } from './http-date.js';
import type {
  CoreClockInternal,
  CoreClockOptions,
  DisposableServerTimeClock,
  InternalHeadersSampleOptions,
  InternalSampleInput,
  LiveCalibrationEvent,
  MonotonicReading,
  ReferenceClock,
  ServerTimeClock,
  ServerTimeListener,
  ServerTimeSnapshot,
  TimerController,
} from './types.js';

const MAX_REENTRANT_NOTIFY_PASSES = 32;

interface GlobalPerformanceLike {
  now(): unknown;
  timeOrigin?: unknown;
  timing?: unknown;
}

interface GlobalTimerHost {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

interface SubscriberEntry {
  active: boolean;
  listener: ServerTimeListener;
  lastSnapshot: ServerTimeSnapshot | undefined;
}

interface ScheduledTick {
  handle?: unknown;
}

interface CalibrationEntry {
  listener: (event: LiveCalibrationEvent) => void;
}

const clockInternalRegistry = new WeakMap<ServerTimeClock, CoreClockInternal>();

function isGlobalPerformanceLike(value: unknown): value is GlobalPerformanceLike {
  return isObjectRecord(value) && typeof value['now'] === 'function';
}

function isGlobalTimerHost(value: unknown): value is GlobalTimerHost {
  return (
    isObjectRecord(value) && typeof value['setTimeout'] === 'function' && typeof value['clearTimeout'] === 'function'
  );
}

function readGlobalPerformance(): GlobalPerformanceLike | undefined {
  const root: unknown = globalThis;
  if (!isObjectRecord(root)) {
    return undefined;
  }
  const perf = root['performance'];
  return isGlobalPerformanceLike(perf) ? perf : undefined;
}

function createDefaultReferenceClock(): ReferenceClock {
  let cachedFallbackPerf: GlobalPerformanceLike | undefined = undefined;
  let cachedFallbackOrigin: number | undefined = undefined;

  return {
    wallNow(): number {
      return Date.now();
    },
    readMonotonic(): MonotonicReading | undefined {
      const perf = readGlobalPerformance();
      if (perf === undefined) {
        return undefined;
      }

      const rawNow = perf.now();
      if (typeof rawNow !== 'number' || !Number.isFinite(rawNow)) {
        throw new Error('Monotonic clock reading is not finite');
      }

      const rawTimeOrigin = perf.timeOrigin;
      if (rawTimeOrigin !== undefined) {
        if (typeof rawTimeOrigin !== 'number' || !Number.isFinite(rawTimeOrigin)) {
          throw new Error('Monotonic clock timeOrigin is not finite');
        }
        return { origin: rawTimeOrigin, now: rawNow };
      }

      const rawTiming = perf.timing;
      if (isObjectRecord(rawTiming)) {
        const navStart = rawTiming['navigationStart'];
        if (typeof navStart === 'number' && Number.isFinite(navStart) && navStart > 0) {
          return { origin: navStart, now: rawNow };
        }
      }

      if (cachedFallbackPerf !== perf || cachedFallbackOrigin === undefined) {
        const derived = Date.now() - rawNow;
        if (!Number.isFinite(derived)) {
          throw new Error('Derived monotonic origin is not finite');
        }
        cachedFallbackPerf = perf;
        cachedFallbackOrigin = derived;
      }
      return { origin: cachedFallbackOrigin, now: rawNow };
    },
  };
}

function createDefaultTimerController(): TimerController {
  return {
    setTimeout(callback: () => void, delayMs: number): unknown {
      const root: unknown = globalThis;
      if (!isGlobalTimerHost(root)) {
        return undefined;
      }
      return root.setTimeout(callback, delayMs);
    },
    clearTimeout(handle: unknown): void {
      const root: unknown = globalThis;
      if (!isGlobalTimerHost(root)) {
        return;
      }
      root.clearTimeout(handle);
    },
  };
}

function createFrozenSnapshot(time: number, isRelativeAccurate: boolean): ServerTimeSnapshot {
  return Object.freeze({ time, isRelativeAccurate });
}

export function bindCoreClockInternal(clock: ServerTimeClock, internal: CoreClockInternal): void {
  clockInternalRegistry.set(clock, internal);
}

export function getCoreClockInternal(clock: ServerTimeClock): CoreClockInternal | undefined {
  return clockInternalRegistry.get(clock);
}

export interface CoreClockBundle {
  publicClock: ServerTimeClock;
  disposableClock: DisposableServerTimeClock;
  internal: CoreClockInternal;
}

export function createCoreClockBundle(options: CoreClockOptions = {}): CoreClockBundle {
  let referenceClock: ReferenceClock = options.referenceClock ?? createDefaultReferenceClock();
  const timers: TimerController = options.timers ?? createDefaultTimerController();
  const tickIntervalMs =
    typeof options.tickIntervalMs === 'number' && Number.isFinite(options.tickIntervalMs) && options.tickIntervalMs > 0
      ? options.tickIntervalMs
      : DEFAULT_TICK_INTERVAL_MS;

  let disposed = false;
  let offsetMs: number | undefined = undefined;
  let referenceMode: 'wall' | 'monotonic' = 'wall';
  let lastMonotonicOrigin: number | undefined = undefined;
  let lastMonotonicNow: number | undefined = undefined;
  let lastMonotonicRef: number | undefined = undefined;
  let monotonicFaulted = false;

  let isRelativeAccurate = false;
  let hasLiveCalibration = false;
  let calibrationSeq = 0;
  let offsetChangeSeq: number | undefined;
  let lastLiveSampleRef: number | undefined = undefined;

  let snapshot: ServerTimeSnapshot | undefined = undefined;
  const subscribers = new Set<SubscriberEntry>();
  const liveCalibrationListeners = new Set<CalibrationEntry>();
  const disposers = new Set<() => void>();

  let activeTick: ScheduledTick | undefined;
  let isNotifying = false;
  let pendingNotify = false;

  function readWallNow(): number {
    return referenceClock.wallNow();
  }

  function tryReadFreshMonotonic(): { origin: number; now: number; ref: number } | undefined {
    const reader = referenceClock.readMonotonic;
    if (reader === undefined) {
      return undefined;
    }
    try {
      const reading = reader();
      if (reading === undefined) {
        return undefined;
      }
      if (
        typeof reading.origin !== 'number' ||
        !Number.isFinite(reading.origin) ||
        typeof reading.now !== 'number' ||
        !Number.isFinite(reading.now)
      ) {
        return undefined;
      }
      const ref = reading.origin + reading.now;
      if (!Number.isFinite(ref)) {
        return undefined;
      }
      return { origin: reading.origin, now: reading.now, ref };
    } catch {
      return undefined;
    }
  }

  function readValidatedActiveMonotonic(): { origin: number; now: number; ref: number } | undefined {
    if (monotonicFaulted) {
      return undefined;
    }
    const fresh = tryReadFreshMonotonic();
    if (fresh === undefined) {
      monotonicFaulted = true;
      return undefined;
    }
    if (lastMonotonicNow !== undefined && fresh.now < lastMonotonicNow) {
      monotonicFaulted = true;
      return undefined;
    }
    if (lastMonotonicRef !== undefined && fresh.ref < lastMonotonicRef) {
      monotonicFaulted = true;
      return undefined;
    }
    lastMonotonicOrigin = fresh.origin;
    lastMonotonicNow = fresh.now;
    lastMonotonicRef = fresh.ref;
    return fresh;
  }

  function clearMonotonicAnchor(): void {
    referenceMode = 'wall';
    lastMonotonicOrigin = undefined;
    lastMonotonicNow = undefined;
    lastMonotonicRef = undefined;
    monotonicFaulted = false;
  }

  function invalidateOnMonotonicFault(): void {
    offsetMs = undefined;
    offsetChangeSeq = undefined;
    isRelativeAccurate = false;
    hasLiveCalibration = false;
    lastLiveSampleRef = undefined;
    clearMonotonicAnchor();
  }

  function computeEstimatedTime(allowInvalidateOnFault: boolean): { time: number; usedOffset: boolean } {
    if (offsetMs === undefined) {
      return { time: readWallNow(), usedOffset: false };
    }

    if (referenceMode === 'monotonic') {
      const reading = readValidatedActiveMonotonic();
      if (reading === undefined) {
        if (allowInvalidateOnFault) {
          invalidateOnMonotonicFault();
        }
        return { time: readWallNow(), usedOffset: false };
      }
      const corrected = reading.ref + offsetMs;
      if (!isValidTimestampMs(corrected)) {
        monotonicFaulted = true;
        if (allowInvalidateOnFault) {
          invalidateOnMonotonicFault();
        }
        return { time: readWallNow(), usedOffset: false };
      }
      return { time: corrected, usedOffset: true };
    }

    const wallRef = readWallNow();
    const corrected = wallRef + offsetMs;
    if (!isValidTimestampMs(corrected)) {
      return { time: wallRef, usedOffset: false };
    }
    return { time: corrected, usedOffset: true };
  }

  function clearTick(): void {
    const tick = activeTick;
    activeTick = undefined;
    if (tick && 'handle' in tick) {
      timers.clearTimeout(tick.handle);
    }
  }

  function scheduleTick(): void {
    if (disposed || subscribers.size === 0 || activeTick) {
      return;
    }
    // 宿主登记期间可能已重订或重新校准，旧回调和迟到的句柄只属于本次调度。
    const tick: ScheduledTick = {};
    activeTick = tick;
    const handle = timers.setTimeout(() => {
      if (activeTick === tick) handleTick();
    }, tickIntervalMs);
    if (activeTick === tick) {
      tick.handle = handle;
    } else {
      timers.clearTimeout(handle);
    }
  }

  function restartTick(): void {
    clearTick();
    scheduleTick();
  }

  function notifySubscribers(): void {
    if (isNotifying) {
      pendingNotify = true;
      return;
    }
    isNotifying = true;
    try {
      let passes = 0;
      do {
        pendingNotify = false;
        const currentEntries = Array.from(subscribers);
        for (const entry of currentEntries) {
          if (!entry.active || disposed) {
            continue;
          }
          const latestSnapshot = snapshot;
          if (latestSnapshot === undefined || entry.lastSnapshot === latestSnapshot) {
            continue;
          }
          entry.lastSnapshot = latestSnapshot;
          try {
            entry.listener();
          } catch {
            // 隔离订阅回调异常，确保其他订阅者与校时调用方不受影响
          }
        }
        passes += 1;
      } while (pendingNotify && !disposed && snapshot !== undefined && passes < MAX_REENTRANT_NOTIFY_PASSES);
    } finally {
      isNotifying = false;
    }
  }

  function publishSnapshot(nextTime: number, nextAccurate: boolean, notify: boolean, restartTicker = false): void {
    const changed =
      snapshot === undefined || snapshot.time !== nextTime || snapshot.isRelativeAccurate !== nextAccurate;
    if (changed) {
      snapshot = createFrozenSnapshot(nextTime, nextAccurate);
    }
    // 先提交快照并确定本次节拍。回调可同步触发新一轮发布，返回后不再写回旧值或重启计时。
    if (restartTicker && subscribers.size > 0 && !disposed) {
      restartTick();
    }
    if (changed && notify && subscribers.size > 0 && !disposed) {
      notifySubscribers();
    }
  }

  function handleTick(): void {
    activeTick = undefined;
    if (disposed || subscribers.size === 0) {
      return;
    }
    refreshNow();
    scheduleTick();
  }

  function emitLiveCalibration(event: LiveCalibrationEvent, entries: CalibrationEntry[]): void {
    for (const entry of entries) {
      if (disposed || !hasLiveCalibration || calibrationSeq !== event.calibrationSeq) {
        return;
      }
      if (!liveCalibrationListeners.has(entry)) continue;
      try {
        entry.listener(event);
      } catch {
        // 隔离内部持久化或平台观察者异常，不破坏核心状态更新
      }
    }
  }

  function applySample(input: InternalSampleInput, canCommit?: () => boolean): boolean {
    if (disposed) {
      return false;
    }
    const { serverTimeMs, restartTicker = true } = input;
    if (!isValidTimestampMs(serverTimeMs)) {
      return false;
    }

    const kind = input.kind ?? 'manual';
    if (kind === 'auto' && input.requestStartSeq !== undefined && input.requestStartSeq !== calibrationSeq) {
      const canProveNewer =
        input.sampleReferenceMs !== undefined &&
        Number.isFinite(input.sampleReferenceMs) &&
        lastLiveSampleRef !== undefined &&
        input.sampleReferenceMs > lastLiveSampleRef;
      if (!canProveNewer) {
        return false;
      }
    }

    const freshMonotonic = tryReadFreshMonotonic();
    let nextMode: 'wall' | 'monotonic';
    let currentRef: number;

    if (freshMonotonic !== undefined) {
      nextMode = 'monotonic';
      currentRef = freshMonotonic.ref;
    } else {
      nextMode = 'wall';
      currentRef = readWallNow();
    }

    if (!Number.isFinite(currentRef)) {
      return false;
    }

    let sampleRef = currentRef;
    if (input.sampleReferenceMs !== undefined) {
      if (!Number.isFinite(input.sampleReferenceMs) || input.sampleReferenceMs > currentRef) {
        return false;
      }
      sampleRef = input.sampleReferenceMs;
    }

    const nextOffset = serverTimeMs - sampleRef;
    if (!Number.isFinite(nextOffset)) {
      return false;
    }

    const estimatedNow = sampleRef === currentRef ? serverTimeMs : currentRef + nextOffset;
    if (!isValidTimestampMs(estimatedNow)) {
      return false;
    }

    // 读取响应头、参考时钟或核验宿主回调时都可能重入解绑。
    if (canCommit?.() === false || disposed) {
      return false;
    }

    const previousOffsetMs = offsetMs;
    offsetMs = nextOffset;
    if (nextMode === 'monotonic' && freshMonotonic !== undefined) {
      referenceMode = 'monotonic';
      lastMonotonicOrigin = freshMonotonic.origin;
      lastMonotonicNow = freshMonotonic.now;
      lastMonotonicRef = freshMonotonic.ref;
      monotonicFaulted = false;
    } else {
      clearMonotonicAnchor();
    }

    isRelativeAccurate = true;
    hasLiveCalibration = true;
    calibrationSeq += 1;
    lastLiveSampleRef = sampleRef;

    const offsetChanged = previousOffsetMs !== nextOffset;
    if (offsetChanged) offsetChangeSeq = calibrationSeq;
    const event = Object.freeze({
      calibrationSeq,
      offsetChangeSeq,
      offsetMs: nextOffset,
      previousOffsetMs,
      offsetChanged,
      serverTimeMs,
      referenceNowMs: currentRef,
    });
    const entries = Array.from(liveCalibrationListeners);
    publishSnapshot(estimatedNow, true, true, restartTicker);
    emitLiveCalibration(event, entries);
    return true;
  }

  function applyHeaders(headers: unknown, headerOptions: InternalHeadersSampleOptions = {}): boolean {
    if (disposed) {
      return false;
    }
    const receivedAtMs = readWallNow();
    const parsed = extractDateHeader(headers, receivedAtMs);
    if (!parsed.ok) {
      return false;
    }
    return applySample(
      {
        serverTimeMs: parsed.timestampMs,
        sampleReferenceMs: headerOptions.sampleReferenceMs,
        kind: headerOptions.kind,
        requestStartSeq: headerOptions.requestStartSeq,
        restartTicker: headerOptions.restartTicker,
      },
      headerOptions.canCommit,
    );
  }

  function applyCachedOffset(cachedOffsetMs: number, canCommit?: () => boolean): boolean {
    const startSeq = calibrationSeq;
    const canRestore = (): boolean =>
      canCommit?.() !== false && !disposed && !hasLiveCalibration && calibrationSeq === startSeq;
    if (!Number.isFinite(cachedOffsetMs) || !canRestore()) {
      return false;
    }

    const freshMonotonic = tryReadFreshMonotonic();
    const currentRef = freshMonotonic !== undefined ? freshMonotonic.ref : readWallNow();
    if (!Number.isFinite(currentRef)) {
      return false;
    }

    const estimatedNow = currentRef + cachedOffsetMs;
    // 参考读数可能同步触发换代、销毁，甚至先采纳实时样本再使其失效。
    if (!isValidTimestampMs(estimatedNow) || !canRestore()) {
      return false;
    }

    offsetMs = cachedOffsetMs;
    if (freshMonotonic !== undefined) {
      referenceMode = 'monotonic';
      lastMonotonicOrigin = freshMonotonic.origin;
      lastMonotonicNow = freshMonotonic.now;
      lastMonotonicRef = freshMonotonic.ref;
      monotonicFaulted = false;
    } else {
      clearMonotonicAnchor();
    }

    isRelativeAccurate = false;
    publishSnapshot(estimatedNow, false, true);
    return true;
  }

  function refreshSnapshot(notify: boolean, restartTicker = false): boolean {
    if (disposed) {
      return false;
    }
    const startSeq = calibrationSeq;
    const result = computeEstimatedTime(true);
    // 参考时钟返回前可能已有新采纳。旧读数不得覆盖新快照，也不能重排新节拍。
    if (disposed) return false;
    if (startSeq !== calibrationSeq) return offsetMs !== undefined;
    publishSnapshot(result.time, isRelativeAccurate, notify, restartTicker);
    return result.usedOffset;
  }

  function refreshNow(refreshOptions: { restartTicker?: boolean } = {}): boolean {
    return refreshSnapshot(true, refreshOptions.restartTicker);
  }

  function switchReferenceClock(nextClock: ReferenceClock): void {
    if (disposed) {
      return;
    }
    const hadEstimate = offsetMs !== undefined;
    const previousEstimate = hadEstimate ? computeEstimatedTime(true) : undefined;
    referenceClock = nextClock;

    if (!hadEstimate || previousEstimate === undefined || !previousEstimate.usedOffset) {
      clearMonotonicAnchor();
      return;
    }

    const freshMonotonic = tryReadFreshMonotonic();
    const nextRef = freshMonotonic !== undefined ? freshMonotonic.ref : readWallNow();
    if (!Number.isFinite(nextRef)) {
      invalidateOnMonotonicFault();
      return;
    }

    const nextOffset = previousEstimate.time - nextRef;
    if (!Number.isFinite(nextOffset) || !isValidTimestampMs(nextRef + nextOffset)) {
      invalidateOnMonotonicFault();
      return;
    }

    offsetMs = nextOffset;
    if (freshMonotonic !== undefined) {
      referenceMode = 'monotonic';
      lastMonotonicOrigin = freshMonotonic.origin;
      lastMonotonicNow = freshMonotonic.now;
      lastMonotonicRef = freshMonotonic.ref;
      monotonicFaulted = false;
    } else {
      clearMonotonicAnchor();
    }
  }

  function now(): number {
    const startSeq = calibrationSeq;
    const result = computeEstimatedTime(false);
    // 直接采用读钟期间同步发布的结果，避免反复调用可重入的宿主。
    return startSeq !== calibrationSeq && snapshot !== undefined ? snapshot.time : result.time;
  }

  function getSnapshot(): ServerTimeSnapshot {
    if (snapshot === undefined) {
      const result = computeEstimatedTime(false);
      snapshot ??= createFrozenSnapshot(result.time, isRelativeAccurate);
    }
    return snapshot;
  }

  function subscribe(listener: ServerTimeListener): () => void {
    if (typeof listener !== 'function') {
      throw new TypeError('subscribe listener must be a function');
    }
    if (disposed) {
      return () => {};
    }

    const isFirstSubscriber = subscribers.size === 0;
    if (isFirstSubscriber) {
      refreshSnapshot(false);
      if (disposed) return () => {};
    }

    const entry: SubscriberEntry = {
      active: true,
      listener,
      lastSnapshot: snapshot,
    };
    subscribers.add(entry);

    if (isFirstSubscriber) {
      scheduleTick();
    }

    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      entry.active = false;
      subscribers.delete(entry);
      if (subscribers.size === 0) {
        clearTick();
      }
    };
  }

  function syncByTimestamp(ms: number): boolean {
    return applySample({ serverTimeMs: ms, kind: 'manual' });
  }

  function syncByHeaders(headers: unknown): boolean {
    return applyHeaders(headers, { kind: 'manual' });
  }

  function dispose(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    offsetChangeSeq = undefined;
    clearTick();
    for (const entry of subscribers) {
      entry.active = false;
    }
    subscribers.clear();
    liveCalibrationListeners.clear();

    const activeDisposers = Array.from(disposers);
    disposers.clear();
    for (const runDisposer of activeDisposers) {
      try {
        runDisposer();
      } catch {
        // 清理阶段隔离单个释放器异常，确保剩余资源均完成释放
      }
    }
  }

  const internal: CoreClockInternal = {
    isDisposed: () => disposed,
    hasLiveCalibration: () => hasLiveCalibration,
    getOffset: () => offsetMs,
    getCalibrationSeq: () => calibrationSeq,
    getOffsetChangeSeq: () => offsetChangeSeq,
    getLastLiveSampleReference: () => lastLiveSampleRef,
    getReferenceNow(): number | undefined {
      if (referenceMode === 'monotonic') {
        const reading = readValidatedActiveMonotonic();
        if (reading !== undefined) {
          return reading.ref;
        }
        return undefined;
      }
      const fresh = tryReadFreshMonotonic();
      return fresh !== undefined ? fresh.ref : readWallNow();
    },
    getMonotonicOrigin(): number | undefined {
      if (referenceMode === 'monotonic' && !monotonicFaulted && lastMonotonicOrigin !== undefined) {
        return lastMonotonicOrigin;
      }
      const fresh = tryReadFreshMonotonic();
      return fresh !== undefined ? fresh.origin : undefined;
    },
    isMonotonicActive: () => referenceMode === 'monotonic' && !monotonicFaulted,
    applyCachedOffset,
    applySample,
    applyHeaders,
    refreshNow,
    switchReferenceClock,
    onLiveCalibrated(listener: (event: LiveCalibrationEvent) => void): () => void {
      if (disposed) {
        return () => {};
      }
      const entry = { listener };
      liveCalibrationListeners.add(entry);
      return () => {
        liveCalibrationListeners.delete(entry);
      };
    },
    registerDisposer(disposer: () => void): () => void {
      if (disposed) {
        return () => {};
      }
      disposers.add(disposer);
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        disposers.delete(disposer);
      };
    },
    getSubscriberCount: () => subscribers.size,
    hasActiveTimer: () => activeTick !== undefined,
  };

  const publicClock: ServerTimeClock = {
    now,
    getSnapshot,
    subscribe,
    syncByTimestamp,
    syncByHeaders,
  };

  const disposableClock: DisposableServerTimeClock = {
    now,
    getSnapshot,
    subscribe,
    syncByTimestamp,
    syncByHeaders,
    dispose,
  };

  bindCoreClockInternal(publicClock, internal);
  bindCoreClockInternal(disposableClock, internal);

  return { publicClock, disposableClock, internal };
}

export function createCoreServerTime(options?: CoreClockOptions): DisposableServerTimeClock {
  return createCoreClockBundle(options).disposableClock;
}
