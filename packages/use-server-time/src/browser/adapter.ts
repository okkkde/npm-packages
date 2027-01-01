import { getCoreClockInternal, isObjectRecord, normalizeHttpOrigin } from '../core/index.js';
import type { AutoSampleBinding, MonotonicReading, ReferenceClock, ServerTimeClock } from '../core/index.js';
import { selectAutomaticResponseCandidate } from '../core/response.js';
import { createResourceTimingTracker } from './resource-timing.js';
import type { ResourceTimingTracker } from './resource-timing.js';
import { createSessionOffsetWriter, readSessionClockOffset } from './session-storage.js';
import { attachServiceWorkerBridge } from './sw-bridge.js';
import type {
  BrowserAbortControllerLike,
  BrowserDocumentLike,
  BrowserEnvironment,
  BrowserFetchInit,
  BrowserLocationLike,
  BrowserPerformanceLike,
  BrowserPerformanceObserverLike,
  BrowserPerformanceObserverListLike,
  BrowserPlatformController,
  BrowserServiceWorkerContainerLike,
  BrowserStorageLike,
} from './types.js';

interface InFlightRequest {
  controller?: BrowserAbortControllerLike;
}

interface BrowserActivation {
  readonly faviconBinding: AutoSampleBinding;
  readonly workerBinding: AutoSampleBinding;
  readonly tracker: ResourceTimingTracker;
  readonly cleanups: Array<() => void>;
  inFlight?: InFlightRequest;
  requested: boolean;
}

function safelyRelease(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // 单个宿主清理失败不妨碍释放其余资源。
  }
}

function getDefaultDocument(): BrowserDocumentLike | undefined {
  return typeof document !== 'undefined' ? document : undefined;
}

function getDefaultLocation(): BrowserLocationLike | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  try {
    return window.location;
  } catch {
    return undefined;
  }
}

function getDefaultSessionStorage(): BrowserStorageLike | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

function getDefaultPerformance(): BrowserPerformanceLike | undefined {
  return typeof globalThis.performance !== 'undefined' ? globalThis.performance : undefined;
}

function getDefaultServiceWorker(): BrowserServiceWorkerContainerLike | undefined {
  if (typeof navigator === 'undefined') {
    return undefined;
  }
  try {
    return navigator.serviceWorker;
  } catch {
    return undefined;
  }
}

function createDefaultPerformanceObserver(
  callback: (list: BrowserPerformanceObserverListLike) => void,
): BrowserPerformanceObserverLike | undefined {
  if (typeof PerformanceObserver !== 'function') {
    return undefined;
  }
  return new PerformanceObserver((list) => {
    callback(list);
  });
}

function createDefaultAbortController(): BrowserAbortControllerLike | undefined {
  if (typeof AbortController !== 'function') {
    return undefined;
  }
  return new AbortController();
}

function defaultQueueMicrotask(callback: () => void): void {
  if (typeof globalThis.queueMicrotask === 'function') {
    globalThis.queueMicrotask(callback);
    return;
  }
  void Promise.resolve().then(callback);
}

function createBrowserReferenceClock(
  getPerformance: () => BrowserPerformanceLike | undefined,
  wallNow: () => number,
): ReferenceClock {
  let cachedPerf: BrowserPerformanceLike | undefined = undefined;
  let cachedFallbackOrigin: number | undefined = undefined;

  return {
    wallNow,
    readMonotonic(): MonotonicReading | undefined {
      const perf = getPerformance();
      if (perf === undefined || typeof perf.now !== 'function') {
        return undefined;
      }
      const rawNow = perf.now();
      if (typeof rawNow !== 'number' || !Number.isFinite(rawNow)) {
        throw new Error('Monotonic clock reading is not finite');
      }
      if (perf.timeOrigin !== undefined) {
        if (typeof perf.timeOrigin !== 'number' || !Number.isFinite(perf.timeOrigin)) {
          throw new Error('Monotonic clock timeOrigin is not finite');
        }
        return { origin: perf.timeOrigin, now: rawNow };
      }
      const rawTiming = perf.timing;
      if (isObjectRecord(rawTiming)) {
        const navStart = rawTiming['navigationStart'];
        if (typeof navStart === 'number' && Number.isFinite(navStart) && navStart > 0) {
          return { origin: navStart, now: rawNow };
        }
      }
      if (cachedPerf !== perf || cachedFallbackOrigin === undefined) {
        const derived = wallNow() - rawNow;
        if (!Number.isFinite(derived)) {
          throw new Error('Derived monotonic origin is not finite');
        }
        cachedPerf = perf;
        cachedFallbackOrigin = derived;
      }
      return { origin: cachedFallbackOrigin, now: rawNow };
    },
  };
}

function resolveSameOriginFaviconUrl(
  doc: BrowserDocumentLike | undefined,
  loc: BrowserLocationLike | undefined,
  wallNowMs: number,
  requestSeq: number,
): { requestInput: string; resolvedUrl: string; expectedOrigin: string | undefined } {
  const relative = `favicon.ico?t=${wallNowMs}&r=${requestSeq}`;

  let expectedOrigin: string | undefined = undefined;
  if (loc !== undefined) {
    if (typeof loc.origin === 'string' && (loc.origin.startsWith('http://') || loc.origin.startsWith('https://'))) {
      expectedOrigin = loc.origin;
    } else if (typeof loc.href === 'string' && loc.href.length > 0) {
      try {
        const locUrl = new URL(loc.href);
        if (locUrl.protocol === 'http:' || locUrl.protocol === 'https:') {
          expectedOrigin = locUrl.origin;
        }
      } catch {
        expectedOrigin = undefined;
      }
    }
  }

  const baseCandidate =
    doc !== undefined && typeof doc.baseURI === 'string' && doc.baseURI.length > 0
      ? doc.baseURI
      : loc !== undefined && typeof loc.href === 'string' && loc.href.length > 0
        ? loc.href
        : undefined;

  if (baseCandidate !== undefined) {
    try {
      const candidateUrl = new URL(relative, baseCandidate);
      if (expectedOrigin !== undefined && candidateUrl.origin !== expectedOrigin) {
        const sameOriginUrl = new URL(`/${relative}`, expectedOrigin);
        return { requestInput: sameOriginUrl.href, resolvedUrl: sameOriginUrl.href, expectedOrigin };
      }
      return { requestInput: relative, resolvedUrl: candidateUrl.href, expectedOrigin };
    } catch {
      // 回落为相对路径
    }
  }

  if (expectedOrigin !== undefined) {
    try {
      const sameOriginUrl = new URL(`/${relative}`, expectedOrigin);
      return { requestInput: relative, resolvedUrl: sameOriginUrl.href, expectedOrigin };
    } catch {
      // 回落为相对路径
    }
  }

  return { requestInput: relative, resolvedUrl: relative, expectedOrigin };
}

export function isBrowserRuntime(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

export function createBrowserPlatformController(
  clock: ServerTimeClock,
  env: BrowserEnvironment = {},
): BrowserPlatformController {
  const getDocument = env.getDocument ?? getDefaultDocument;
  const getLocation = env.getLocation ?? getDefaultLocation;
  const getSessionStorage = env.getSessionStorage ?? getDefaultSessionStorage;
  // 前一代的 setItem 可能尚未返回，所有激活共用同一写入队列。
  const persistOffset = createSessionOffsetWriter(getSessionStorage);
  const getPerformance = env.getPerformance ?? getDefaultPerformance;
  const getServiceWorker = env.getServiceWorker ?? getDefaultServiceWorker;
  const createObserver = env.createPerformanceObserver ?? createDefaultPerformanceObserver;
  const customFetch = env.fetch;
  const createAbortController = env.createAbortController ?? createDefaultAbortController;
  const scheduleMicrotask = env.queueMicrotask ?? defaultQueueMicrotask;
  const wallNow = env.wallNow ?? (() => Date.now());
  const hasCustomClockInput =
    env.referenceClock !== undefined || env.getPerformance !== undefined || env.wallNow !== undefined;

  let consumerCount = 0;
  let active: BrowserActivation | undefined;
  let initialized = false;
  let firstBatchCalibration: number | undefined;
  let requestCounter = 0;

  function readPerfNow(): number | undefined {
    try {
      const perf = getPerformance();
      if (perf === undefined || typeof perf.now !== 'function') {
        return undefined;
      }
      const value = perf.now();
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  async function triggerFaviconSync(owner: BrowserActivation): Promise<void> {
    const internal = getCoreClockInternal(clock);
    if (active !== owner || !internal || internal.isDisposed() || owner.inFlight) {
      return;
    }

    // 在读取宿主能力前占位，准备期间同步触发的恢复也复用同一请求。
    const request: InFlightRequest = {};
    owner.inFlight = request;
    const ownsRequest = (): boolean => active === owner && owner.inFlight === request && !internal.isDisposed();
    try {
      const send = customFetch ?? globalThis.fetch?.bind(globalThis);
      if (typeof send !== 'function' || !ownsRequest()) return;
      const { requestInput, resolvedUrl, expectedOrigin } = resolveSameOriginFaviconUrl(
        getDocument(),
        getLocation(),
        wallNow(),
        ++requestCounter,
      );
      if (!ownsRequest()) return;
      try {
        request.controller = createAbortController();
      } catch {
        // 不支持取消时，仍可通过请求身份丢弃迟到的响应。
      }
      if (!ownsRequest()) {
        safelyRelease(() => request.controller?.abort());
        return;
      }
      const signal = request.controller?.signal;
      const canCommit = (): boolean => signal?.aborted !== true && ownsRequest();
      const init: BrowserFetchInit = { method: 'HEAD', cache: 'no-cache', signal };
      const token = owner.tracker.beginRequest(resolvedUrl, readPerfNow());
      const requestSource = normalizeHttpOrigin(resolvedUrl);
      if (!canCommit()) return;

      // 准备期间的新样本先于实际发送，只有发送后的更新才参与乱序保护。
      const samplingRequest = internal.beginAutoRequest(owner.faviconBinding, requestSource);
      if (!ownsRequest()) return;
      owner.requested = true;
      const response = await send(requestInput, init);
      if (samplingRequest === undefined || active !== owner || owner.inFlight !== request) return;
      const observation = internal.observeAutoSample(owner.faviconBinding, samplingRequest);
      if (observation === undefined || !canCommit()) return;

      const type = response.type;
      if (type === 'opaque' || type === 'opaqueredirect' || type === 'error') return;
      const responseUrl = response.url || undefined;
      if (responseUrl !== undefined && expectedOrigin !== undefined && new URL(responseUrl).origin !== expectedOrigin) {
        return;
      }
      const redirected = response.redirected === true;
      const source =
        responseUrl === undefined ? (redirected ? undefined : requestSource) : normalizeHttpOrigin(responseUrl);
      const { monotonicOrigin, referenceMs } = observation;
      const evidence =
        monotonicOrigin !== undefined && env.referenceClock === undefined && !redirected
          ? owner.tracker.resolveResponseEvidence(
              token,
              responseUrl,
              referenceMs - monotonicOrigin,
              monotonicOrigin,
              referenceMs,
            )
          : undefined;
      if (!canCommit()) return;
      const candidate = selectAutomaticResponseCandidate({
        readHeaders: () => response.headers,
        receivedAtMs: observation.receivedAtMs,
        knownCached: evidence?.knownCached,
      });
      if (candidate.kind !== 'date') return;
      observation.commit(candidate, {
        source,
        sampleReferenceMs: evidence?.sampleReferenceMs,
        restartTicker: true,
        canCommit,
      });
    } catch {
      // 宿主读取异常、请求失败和主动取消均保留当前估值。
    } finally {
      if (owner.inFlight === request) owner.inFlight = undefined;
    }
  }

  function activate(): void {
    const internal = getCoreClockInternal(clock);
    if (active || !internal || internal.isDisposed()) return;

    const owner: BrowserActivation = {
      faviconBinding: internal.createAutoSampleBinding(),
      workerBinding: internal.createAutoSampleBinding(),
      tracker: createResourceTimingTracker(getPerformance, (callback) =>
        createObserver((list) => {
          if (isCurrent()) callback(list);
        }),
      ),
      cleanups: [],
      requested: false,
    };
    active = owner;
    const isCurrent = (): boolean => active === owner && !internal.isDisposed();
    const own = (cleanup: () => void): boolean => {
      if (!isCurrent()) {
        safelyRelease(cleanup);
        return false;
      }
      owner.cleanups.push(cleanup);
      return true;
    };

    // 在读取任何缓存前接收本代的实时变化。重订不承接旧代尚未落盘的偏移。
    const activatedAt = internal.getCalibrationSeq();
    const unsubscribe = internal.onLiveCalibrated(({ calibrationSeq, offsetChangeSeq, offsetMs }) => {
      if (offsetChangeSeq === undefined || offsetChangeSeq <= activatedAt) return;
      persistOffset({
        changeSeq: offsetChangeSeq,
        offsetMs,
        isCurrent: () =>
          isCurrent() &&
          internal.hasLiveCalibration() &&
          internal.getCalibrationSeq() === calibrationSeq &&
          internal.getOffsetChangeSeq() === offsetChangeSeq,
      });
    });
    if (!own(unsubscribe)) return;

    // 仅最初一次 0→1 有资格免请求。同步重挂沿用同一份预校准，不能重新取得资格。
    if (!initialized) {
      initialized = true;
      if (internal.hasLiveCalibration()) firstBatchCalibration = internal.getCalibrationSeq();
      if (hasCustomClockInput || !internal.isMonotonicActive()) {
        internal.switchReferenceClock(env.referenceClock ?? createBrowserReferenceClock(getPerformance, wallNow));
      }
    }
    if (!isCurrent()) return;
    const initialCalibration = firstBatchCalibration;
    const cachedOffset = internal.hasLiveCalibration() ? undefined : readSessionClockOffset(getSessionStorage);
    if (!isCurrent()) return;
    const restoredFromCache =
      cachedOffset !== undefined &&
      internal.applyCachedOffset(cachedOffset, () => isCurrent() && internal.getCalibrationSeq() === activatedAt);
    if (!isCurrent()) return;
    owner.tracker.start();
    if (!own(owner.tracker.stop)) return;

    const doc = getDocument();
    if (
      doc !== undefined &&
      typeof doc.addEventListener === 'function' &&
      typeof doc.removeEventListener === 'function'
    ) {
      let lastVisibilityState = doc.visibilityState;
      const handleVisibilityChange = (): void => {
        if (!isCurrent()) return;
        const nextState = doc.visibilityState;
        if (!isCurrent()) return;
        const previousState = lastVisibilityState;
        lastVisibilityState = nextState;
        if (nextState === 'visible' && previousState !== 'visible') {
          internal.refreshNow({ restartTicker: true });
          if (isCurrent()) void triggerFaviconSync(owner);
        }
      };
      const detach = (): void => doc.removeEventListener('visibilitychange', handleVisibilityChange);
      try {
        doc.addEventListener('visibilitychange', handleVisibilityChange);
        if (!own(detach)) return;
      } catch {
        safelyRelease(detach);
      }
    }

    if (!isCurrent()) return;
    const detachWorker = attachServiceWorkerBridge(
      getServiceWorker,
      getDocument,
      getLocation,
      () => internal.observeAutoSample(owner.workerBinding),
      isCurrent,
    );
    if (!own(detachWorker)) return;

    // 缓存命中或核心首次订阅时已有刷新。混合订阅只补发当前快照，保留原节拍。
    if (!restoredFromCache && internal.getSubscriberCount() > 0) {
      internal.refreshNow({ restartTicker: false });
    }

    scheduleMicrotask(() => {
      firstBatchCalibration = undefined;
      if (!isCurrent() || owner.requested) return;
      if (
        initialCalibration !== undefined &&
        internal.hasLiveCalibration() &&
        internal.getCalibrationSeq() === initialCalibration
      ) {
        return;
      }
      void triggerFaviconSync(owner);
    });
  }

  function deactivate(): void {
    const owner = active;
    if (!owner) return;
    // abort、移除监听、disconnect 均可能同步重订。先整代摘除，之后只清理局部资源。
    active = undefined;
    const request = owner.inFlight;
    owner.inFlight = undefined;
    const internal = getCoreClockInternal(clock);
    internal?.releaseAutoSampleBinding(owner.faviconBinding);
    internal?.releaseAutoSampleBinding(owner.workerBinding);
    const cleanups = owner.cleanups.splice(0);
    safelyRelease(() => request?.controller?.abort());
    for (const cleanup of cleanups) safelyRelease(cleanup);
  }

  return {
    acquire(): () => void {
      consumerCount += 1;
      if (consumerCount === 1) {
        activate();
      }
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        consumerCount -= 1;
        if (consumerCount <= 0) {
          consumerCount = 0;
          deactivate();
        }
      };
    },
    isActive: () => active !== undefined,
    getConsumerCount: () => consumerCount,
  };
}
