import { DEFAULT_TICK_INTERVAL_MS, isObjectRecord, isValidTimestampMs } from './guards.js';
import { extractDateHeader } from './http-date.js';
import { activeSampleQuality, canStoreDate, canUseDate, sampleIsAfter, timestampQuality } from './precision.js';
import type { SampleQuality } from './precision.js';
import { DateSampleWindows, extendDateWindow, MAX_AUTO_DELAY_MS, SAMPLE_WINDOW_MS } from './sampling.js';
import type { AutoSampleSource } from './sampling.js';
import type {
  AutoSampleBinding,
  AutoSampleCandidate,
  AutoSampleCommitOptions,
  AutoSampleObservation,
  AutoSampleRequest,
  CoreClockInternal,
  CoreClockOptions,
  DisposableServerTimeClock,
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

interface SampleReference {
  readonly ref: number;
  readonly monotonic?: MonotonicReading;
}

interface RequestState {
  readonly binding: AutoSampleBinding;
  readonly epoch: number;
  readonly order: number;
  readonly calibrationSeq: number;
  readonly sentAtMs: number;
  readonly source: AutoSampleSource | undefined;
  readonly window: symbol | undefined;
  settled: boolean;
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
  let sampleQuality: SampleQuality | undefined;
  let referenceEpoch = 0;
  let estimateVersion = 0;
  let lastSampleReferenceMs: number | undefined;
  let lastSampleOrigin: number | undefined;
  let nextRequestOrder = 0;
  let highestAcceptedRequestOrder = 0;
  const dateWindows = new DateSampleWindows();
  const autoBindings = new WeakSet<AutoSampleBinding>();
  const autoRequests = new WeakMap<AutoSampleRequest, RequestState>();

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

  function tryReadFreshMonotonic(clock = referenceClock): { origin: number; now: number; ref: number } | undefined {
    try {
      const reader = clock.readMonotonic;
      if (reader === undefined) return undefined;
      const reading = reader();
      if (reading === undefined) {
        return undefined;
      }
      const { origin, now } = reading;
      if (!Number.isFinite(origin) || !Number.isFinite(now)) return undefined;
      const ref = origin + now;
      if (!Number.isFinite(ref)) {
        return undefined;
      }
      return { origin, now, ref };
    } catch {
      return undefined;
    }
  }

  function readValidatedActiveMonotonic(): { origin: number; now: number; ref: number } | undefined {
    if (monotonicFaulted) {
      return undefined;
    }
    const version = estimateVersion;
    const fresh = tryReadFreshMonotonic();
    if (version !== estimateVersion) return undefined;
    if (!isValidActiveMonotonic(fresh)) {
      markMonotonicFault();
      return undefined;
    }
    lastMonotonicOrigin = fresh.origin;
    lastMonotonicNow = fresh.now;
    lastMonotonicRef = fresh.ref;
    return fresh;
  }

  function isValidActiveMonotonic(
    fresh: { origin: number; now: number; ref: number } | undefined,
  ): fresh is { origin: number; now: number; ref: number } {
    return (
      fresh !== undefined &&
      fresh.origin === lastMonotonicOrigin &&
      (lastMonotonicNow === undefined || fresh.now >= lastMonotonicNow) &&
      (lastMonotonicRef === undefined || fresh.ref >= lastMonotonicRef)
    );
  }

  function resetSampleReference(): void {
    referenceEpoch += 1;
    estimateVersion += 1;
    lastSampleReferenceMs = undefined;
    lastSampleOrigin = undefined;
    dateWindows.clear();
  }

  function markMonotonicFault(): void {
    if (monotonicFaulted) return;
    monotonicFaulted = true;
    resetSampleReference();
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
    sampleQuality = undefined;
    resetSampleReference();
    clearMonotonicAnchor();
  }

  function readWallEstimateReference(): number {
    const version = estimateVersion;
    const wallRef = readWallNow();
    const previous = lastSampleReferenceMs;
    if (
      isCurrentEstimate(version) &&
      previous !== undefined &&
      lastSampleOrigin === undefined &&
      Number.isFinite(wallRef)
    ) {
      if (wallRef < previous) {
        moveProtection(previous, wallRef);
        resetSampleReference();
      }
      lastSampleReferenceMs = wallRef;
    }
    return wallRef;
  }

  function computeEstimatedTime(allowInvalidateOnFault: boolean): { time: number; usedOffset: boolean } {
    const offset = offsetMs;
    if (offset === undefined) {
      return { time: readWallEstimateReference(), usedOffset: false };
    }

    if (referenceMode === 'monotonic') {
      const reading = readValidatedActiveMonotonic();
      if (reading === undefined) {
        if (allowInvalidateOnFault && monotonicFaulted) {
          invalidateOnMonotonicFault();
        }
        return { time: readWallNow(), usedOffset: false };
      }
      const corrected = reading.ref + offset;
      if (!isValidTimestampMs(corrected)) {
        markMonotonicFault();
        if (allowInvalidateOnFault) {
          invalidateOnMonotonicFault();
        }
        return { time: readWallNow(), usedOffset: false };
      }
      return { time: corrected, usedOffset: true };
    }

    const wallRef = readWallEstimateReference();
    const corrected = wallRef + offset;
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

  function isCurrentEstimate(version: number): boolean {
    return !disposed && version === estimateVersion;
  }

  function moveProtection(previousRef: number, nextRef: number): void {
    if (sampleQuality !== undefined) {
      const remaining = Math.max(0, sampleQuality.expiresAt - previousRef);
      sampleQuality = remaining === 0 ? undefined : { ...sampleQuality, expiresAt: nextRef + remaining };
    }
  }

  function readSampleReference(
    version: number,
    wallMs?: number,
    explicit = false,
  ): (SampleReference & { version: number }) | undefined {
    try {
      const fresh = tryReadFreshMonotonic();
      if (!isCurrentEstimate(version)) return undefined;
      if (referenceMode === 'monotonic' && !explicit && (monotonicFaulted || !isValidActiveMonotonic(fresh))) {
        markMonotonicFault();
        return undefined;
      }
      const ref = fresh?.ref ?? wallMs ?? readWallNow();
      if (!isCurrentEstimate(version) || !Number.isFinite(ref)) return undefined;
      const previous = lastSampleReferenceMs;
      if (previous !== undefined && (lastSampleOrigin !== fresh?.origin || ref < previous)) {
        if (referenceMode === 'monotonic' && !explicit) {
          markMonotonicFault();
          return undefined;
        }
        moveProtection(previous, ref);
        resetSampleReference();
      }

      const reading = { ref, monotonic: fresh, version: estimateVersion };
      lastSampleReferenceMs = ref;
      lastSampleOrigin = fresh?.origin;
      return reading;
    } catch {
      return undefined;
    }
  }

  function setReferenceAnchor(current: SampleReference): void {
    if (current.monotonic !== undefined) {
      referenceMode = 'monotonic';
      lastMonotonicOrigin = current.monotonic.origin;
      lastMonotonicNow = current.monotonic.now;
      lastMonotonicRef = current.ref;
      monotonicFaulted = false;
    } else {
      clearMonotonicAnchor();
    }
  }

  function commitCalibration(
    current: SampleReference,
    sampleRef: number,
    serverTimeMs: number,
    nextOffset: number,
    estimatedNow: number,
    quality: SampleQuality | undefined,
    restartTicker: boolean,
  ): boolean {
    const previousOffsetMs = offsetMs;
    offsetMs = nextOffset;
    sampleQuality = quality;
    setReferenceAnchor(current);
    isRelativeAccurate = true;
    hasLiveCalibration = true;
    estimateVersion += 1;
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
      referenceNowMs: current.ref,
    });
    const entries = Array.from(liveCalibrationListeners);
    publishSnapshot(estimatedNow, true, true, restartTicker);
    emitLiveCalibration(event, entries);
    return true;
  }

  function checkOwner(canCommit: (() => boolean) | undefined): boolean {
    try {
      return canCommit?.() !== false;
    } catch {
      return false;
    }
  }

  function createAutoSampleBinding(): AutoSampleBinding {
    const binding = Object.freeze({ identity: Symbol() });
    if (!disposed) autoBindings.add(binding);
    return binding;
  }

  function releaseAutoSampleBinding(binding: AutoSampleBinding): void {
    autoBindings.delete(binding);
    if (dateWindows.release(binding)) estimateVersion += 1;
    if (sampleQuality?.kind === 'provisional' && sampleQuality.binding === binding) {
      sampleQuality = { ...sampleQuality, source: undefined };
    }
  }

  function beginAutoRequest(binding: AutoSampleBinding, source?: AutoSampleSource): AutoSampleRequest | undefined {
    if (disposed || !autoBindings.has(binding)) return undefined;
    const reading = readSampleReference(estimateVersion);
    if (reading === undefined || !isCurrentEstimate(reading.version) || !autoBindings.has(binding)) return undefined;
    const previous = source === undefined ? undefined : dateWindows.find(binding, source, true);
    const window =
      previous !== undefined && reading.ref < previous.window.firstReferenceMs + SAMPLE_WINDOW_MS
        ? previous.identity
        : undefined;
    const request = Object.freeze({ identity: Symbol() });
    autoRequests.set(request, {
      binding,
      // 起点读钟可能同步发出其他请求，此时按读钟完成后实际交给调用方的顺序编号。
      order: ++nextRequestOrder,
      epoch: referenceEpoch,
      calibrationSeq,
      sentAtMs: reading.ref,
      source,
      window,
      settled: false,
    });
    return request;
  }

  function requestIsCurrent(binding: AutoSampleBinding, request: RequestState): boolean {
    return (
      request.binding === binding &&
      !request.settled &&
      request.epoch === referenceEpoch &&
      request.order > highestAcceptedRequestOrder &&
      (request.window === undefined || dateWindows.has(request.window))
    );
  }

  function observeAutoSample(binding: AutoSampleBinding, token?: AutoSampleRequest): AutoSampleObservation | undefined {
    if (disposed || !autoBindings.has(binding)) return undefined;
    const request = token === undefined ? undefined : autoRequests.get(token);
    if (token !== undefined && (request === undefined || !requestIsCurrent(binding, request))) return undefined;

    const started = estimateVersion;
    const observed = readSampleReference(started);
    if (observed === undefined || (request !== undefined && !requestIsCurrent(binding, request))) return undefined;
    let receivedAtMs: number;
    try {
      receivedAtMs = observed.monotonic === undefined ? observed.ref : readWallNow();
    } catch {
      return undefined;
    }
    if (
      !isCurrentEstimate(observed.version) ||
      !autoBindings.has(binding) ||
      !Number.isFinite(receivedAtMs) ||
      (request !== undefined && !requestIsCurrent(binding, request))
    ) {
      return undefined;
    }

    let settled = false;
    return {
      receivedAtMs,
      referenceMs: observed.ref,
      monotonicOrigin: observed.monotonic?.origin,
      commit(candidate, options = {}) {
        if (settled) return false;
        settled = true;
        return commitAutomatic(binding, request, observed, candidate, options);
      },
    };
  }

  function commitAutomatic(
    binding: AutoSampleBinding,
    request: RequestState | undefined,
    observed: SampleReference & { version: number },
    candidate: AutoSampleCandidate,
    options: AutoSampleCommitOptions,
  ): boolean {
    if (request !== undefined) {
      if (!requestIsCurrent(binding, request)) return false;
      request.settled = true;
    }
    if (!isCurrentEstimate(observed.version) || !autoBindings.has(binding)) return false;
    const { kind, timestampMs } = candidate;
    if (!isValidTimestampMs(timestampMs)) return false;
    const receivedRef = options.sampleReferenceMs ?? observed.ref;
    const sentAtMs = request?.sentAtMs;
    if (
      !Number.isFinite(receivedRef) ||
      receivedRef > observed.ref ||
      (sentAtMs !== undefined && (receivedRef < sentAtMs || receivedRef - sentAtMs >= MAX_AUTO_DELAY_MS))
    ) {
      return false;
    }
    if (
      request !== undefined &&
      request.calibrationSeq !== calibrationSeq &&
      (options.sampleReferenceMs === undefined || lastLiveSampleRef === undefined || receivedRef <= lastLiveSampleRef)
    ) {
      return false;
    }
    const current = readSampleReference(observed.version);
    if (
      current === undefined ||
      current.ref < observed.ref ||
      current.ref - receivedRef >= MAX_AUTO_DELAY_MS ||
      !checkOwner(options.canCommit) ||
      !isCurrentEstimate(observed.version) ||
      !autoBindings.has(binding)
    ) {
      return false;
    }

    const source = 'source' in options ? options.source : request?.source;
    const offset = timestampMs - receivedRef;
    if (!isValidTimestampMs(current.ref + offset)) return false;
    const active = activeSampleQuality(sampleQuality, receivedRef, sentAtMs);
    const restartTicker = options.restartTicker ?? true;
    if (kind === 'timestamp') {
      const quality = timestampQuality(active, { binding, source }, offset, offsetMs, receivedRef, sentAtMs);
      if (quality === undefined) return false;
      if (sentAtMs !== undefined) dateWindows.clear();
      else discardExpiredConstraints(receivedRef);
      if (request !== undefined) highestAcceptedRequestOrder = request.order;
      return commitCalibration(current, receivedRef, timestampMs, offset, current.ref + offset, quality, restartTicker);
    }

    const bounded = sentAtMs !== undefined;
    if (!canStoreDate(active, bounded)) return false;
    const record = source === undefined ? undefined : dateWindows.find(binding, source, bounded);
    if (active?.kind === 'phase' && !bounded && record?.identity !== active.window) return false;
    const previous = record?.window;
    const windowDeadline = previous === undefined ? undefined : previous.firstReferenceMs + SAMPLE_WINDOW_MS;
    if (
      windowDeadline !== undefined &&
      receivedRef >= windowDeadline &&
      !sampleIsAfter(receivedRef, sentAtMs, windowDeadline)
    ) {
      return false;
    }
    const wasHeldByExpiredQuality =
      previous !== undefined &&
      active === undefined &&
      sampleQuality !== undefined &&
      previous.firstReferenceMs < sampleQuality.expiresAt;
    const usableRecord =
      record !== undefined && windowDeadline !== undefined && receivedRef < windowDeadline && !wasHeldByExpiredQuality
        ? record
        : undefined;
    const window = extendDateWindow(usableRecord?.window, timestampMs, receivedRef, sentAtMs);
    if (window === undefined || !isValidTimestampMs(current.ref + window.offsetMs)) return false;
    const identity = usableRecord?.identity ?? Symbol();
    const expiresAt = window.firstReferenceMs + SAMPLE_WINDOW_MS;
    const quality: SampleQuality | undefined = window.narrowed
      ? bounded
        ? { kind: 'bounded', expiresAt, errorMs: (window.upper - window.lower) / 2 }
        : { kind: 'phase', expiresAt, window: identity }
      : undefined;
    const shouldPublish =
      canUseDate(active, quality) && (quality !== undefined || usableRecord?.window.offsetMs !== window.offsetMs);
    if (source === undefined && !shouldPublish) return false;

    if (active === undefined) discardExpiredConstraints(receivedRef);
    if (source !== undefined) {
      dateWindows.store({ binding, source, bounded, identity, window }, receivedRef);
    }
    if (request !== undefined) highestAcceptedRequestOrder = request.order;
    if (!shouldPublish) {
      estimateVersion += 1;
      return false;
    }
    return commitCalibration(
      current,
      receivedRef,
      timestampMs,
      window.offsetMs,
      current.ref + window.offsetMs,
      quality,
      restartTicker,
    );
  }

  function discardExpiredConstraints(referenceMs: number): void {
    if (sampleQuality !== undefined && referenceMs >= sampleQuality.expiresAt) {
      dateWindows.discardBefore(sampleQuality.expiresAt);
    }
  }

  function syncByTimestamp(serverTimeMs: number): boolean {
    if (disposed || !isValidTimestampMs(serverTimeMs)) return false;
    const current = readSampleReference(estimateVersion, undefined, true);
    if (current === undefined) return false;
    const offset = serverTimeMs - current.ref;
    if (!Number.isFinite(offset)) return false;
    dateWindows.clear();
    return commitCalibration(
      current,
      current.ref,
      serverTimeMs,
      offset,
      serverTimeMs,
      { kind: 'explicit', expiresAt: current.ref + SAMPLE_WINDOW_MS },
      true,
    );
  }

  function syncByHeaders(headers: unknown): boolean {
    if (disposed) return false;
    const version = estimateVersion;
    let wallMs: number;
    try {
      wallMs = readWallNow();
    } catch {
      return false;
    }
    const observed = readSampleReference(version, wallMs);
    if (observed === undefined) return false;
    const parsed = extractDateHeader(headers, wallMs);
    if (
      !parsed.ok ||
      !isCurrentEstimate(observed.version) ||
      activeSampleQuality(sampleQuality, observed.ref) !== undefined
    ) {
      return false;
    }
    const current = readSampleReference(observed.version);
    if (current === undefined || current.ref < observed.ref || !isCurrentEstimate(observed.version)) return false;
    const offset = parsed.timestampMs - observed.ref;
    const estimatedNow = current.ref + offset;
    if (!isValidTimestampMs(estimatedNow)) return false;
    discardExpiredConstraints(observed.ref);
    return commitCalibration(current, observed.ref, parsed.timestampMs, offset, estimatedNow, undefined, true);
  }

  function applyCachedOffset(cachedOffsetMs: number, canCommit?: () => boolean): boolean {
    const version = estimateVersion;
    const canRestore = (): boolean => checkOwner(canCommit) && isCurrentEstimate(version) && !hasLiveCalibration;
    if (!Number.isFinite(cachedOffsetMs) || !canRestore()) {
      return false;
    }

    const current = readSampleReference(version);
    if (current === undefined) return false;
    const estimatedNow = current.ref + cachedOffsetMs;
    // 参考读数可能同步触发换代、销毁，甚至先采纳实时样本再使其失效。
    if (!isValidTimestampMs(estimatedNow) || !canRestore()) {
      return false;
    }

    offsetMs = cachedOffsetMs;
    setReferenceAnchor(current);
    estimateVersion += 1;
    isRelativeAccurate = false;
    publishSnapshot(estimatedNow, false, true);
    return true;
  }

  function refreshSnapshot(notify: boolean, restartTicker = false): boolean {
    if (disposed) {
      return false;
    }
    const startSeq = calibrationSeq;
    const startClock = referenceClock;
    const result = computeEstimatedTime(true);
    // 参考时钟返回前可能已有新采纳。旧读数不得覆盖新快照，也不能重排新节拍。
    if (disposed) return false;
    if (startSeq !== calibrationSeq || startClock !== referenceClock) return offsetMs !== undefined;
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
    const oldOffset = offsetMs;
    const oldClock = referenceClock;
    const startSeq = calibrationSeq;
    const previousEstimate = oldOffset === undefined ? undefined : computeEstimatedTime(true);
    if (disposed || oldClock !== referenceClock || startSeq !== calibrationSeq) return;

    if (oldOffset === undefined || previousEstimate === undefined || !previousEstimate.usedOffset) {
      referenceClock = nextClock;
      resetSampleReference();
      clearMonotonicAnchor();
      return;
    }

    const version = estimateVersion;
    const freshMonotonic = tryReadFreshMonotonic(nextClock);
    let nextRef: number;
    try {
      nextRef = freshMonotonic?.ref ?? nextClock.wallNow();
    } catch {
      nextRef = Number.NaN;
    }
    if (!isCurrentEstimate(version)) return;
    referenceClock = nextClock;
    resetSampleReference();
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
    moveProtection(previousEstimate.time - oldOffset, nextRef);
    lastLiveSampleRef = undefined;
    const reading = { ref: nextRef, monotonic: freshMonotonic };
    lastSampleReferenceMs = nextRef;
    lastSampleOrigin = freshMonotonic?.origin;
    setReferenceAnchor(reading);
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

  function dispose(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    dateWindows.clear();
    sampleQuality = undefined;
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
    createAutoSampleBinding,
    releaseAutoSampleBinding,
    beginAutoRequest,
    observeAutoSample,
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
