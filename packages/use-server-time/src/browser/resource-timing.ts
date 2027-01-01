import type {
  BrowserPerformanceLike,
  BrowserPerformanceObserverLike,
  BrowserPerformanceObserverListLike,
  BrowserResourceEntryLike,
} from './types.js';

const MAX_OBSERVED_ENTRIES = 200;

export interface ResourceRequestToken {
  readonly requestUrl: string;
  readonly requestStartPerfNow: number | undefined;
  readonly preExistingEntries: ReadonlySet<BrowserResourceEntryLike>;
}

interface ResourceResponseEvidence {
  readonly sampleReferenceMs: number;
  readonly knownCached: boolean;
}

export interface ResourceTimingTracker {
  start(): void;
  stop(): void;
  beginRequest(requestUrl: string, requestStartPerfNow: number | undefined): ResourceRequestToken;
  resolveResponseEvidence(
    token: ResourceRequestToken,
    responseUrl: string | undefined,
    receivePerfNow: number | undefined,
    monotonicOrigin: number | undefined,
    currentReferenceNow: number | undefined,
  ): ResourceResponseEvidence | undefined;
}

function readExistingPerformanceEntries(
  getPerformance: () => BrowserPerformanceLike | undefined,
): readonly BrowserResourceEntryLike[] {
  try {
    const perf = getPerformance();
    if (perf === undefined || typeof perf.getEntriesByType !== 'function') {
      return [];
    }
    const entries = perf.getEntriesByType('resource');
    return Array.from(entries);
  } catch {
    return [];
  }
}

export function createResourceTimingTracker(
  getPerformance: () => BrowserPerformanceLike | undefined,
  createObserver: (
    callback: (list: BrowserPerformanceObserverListLike) => void,
  ) => BrowserPerformanceObserverLike | undefined,
): ResourceTimingTracker {
  let observer: BrowserPerformanceObserverLike | undefined = undefined;
  const observedEntries: BrowserResourceEntryLike[] = [];
  const consumedEntries = new WeakSet<BrowserResourceEntryLike>();

  function recordEntry(entry: BrowserResourceEntryLike): void {
    if (typeof entry.name !== 'string' || entry.name.length === 0) {
      return;
    }
    observedEntries.push(entry);
    if (observedEntries.length > MAX_OBSERVED_ENTRIES) {
      observedEntries.splice(0, observedEntries.length - MAX_OBSERVED_ENTRIES);
    }
  }

  function start(): void {
    if (observer !== undefined) {
      return;
    }
    try {
      const nextObserver = createObserver((list) => {
        try {
          const entries = list.getEntries();
          for (const entry of entries) {
            recordEntry(entry);
          }
        } catch {
          // 隔离性能观察回调异常，避免影响主流程
        }
      });
      if (nextObserver === undefined) {
        return;
      }
      try {
        nextObserver.observe({ type: 'resource', buffered: true });
        observer = nextObserver;
      } catch {
        try {
          nextObserver.observe({ entryTypes: ['resource'] });
          observer = nextObserver;
          for (const existing of readExistingPerformanceEntries(getPerformance)) {
            recordEntry(existing);
          }
        } catch {
          try {
            nextObserver.disconnect();
          } catch {
            // 忽略清理异常
          }
        }
      }
    } catch {
      observer = undefined;
    }
  }

  function stop(): void {
    const current = observer;
    observer = undefined;
    if (current !== undefined) {
      try {
        current.disconnect();
      } catch {
        // 忽略断开异常
      }
    }
    observedEntries.length = 0;
  }

  function beginRequest(requestUrl: string, requestStartPerfNow: number | undefined): ResourceRequestToken {
    const preExisting = new Set<BrowserResourceEntryLike>();
    for (const entry of observedEntries) {
      preExisting.add(entry);
    }
    for (const entry of readExistingPerformanceEntries(getPerformance)) {
      preExisting.add(entry);
    }
    return {
      requestUrl,
      requestStartPerfNow,
      preExistingEntries: preExisting,
    };
  }

  function resolveResponseEvidence(
    token: ResourceRequestToken,
    responseUrl: string | undefined,
    receivePerfNow: number | undefined,
    monotonicOrigin: number | undefined,
    currentReferenceNow: number | undefined,
  ): ResourceResponseEvidence | undefined {
    if (
      token.requestStartPerfNow === undefined ||
      !Number.isFinite(token.requestStartPerfNow) ||
      receivePerfNow === undefined ||
      !Number.isFinite(receivePerfNow) ||
      receivePerfNow < token.requestStartPerfNow ||
      monotonicOrigin === undefined ||
      !Number.isFinite(monotonicOrigin) ||
      currentReferenceNow === undefined ||
      !Number.isFinite(currentReferenceNow)
    ) {
      return undefined;
    }

    // 重定向目标可能同时有其他 fetch。只有响应与原始完整地址一致，才能据此判序。
    const { requestUrl } = token;
    if (responseUrl !== requestUrl || !(requestUrl.startsWith('https://') || requestUrl.startsWith('http://'))) {
      return undefined;
    }

    const seen = new Set<BrowserResourceEntryLike>();
    const candidates: BrowserResourceEntryLike[] = [];

    const consider = (entry: BrowserResourceEntryLike): void => {
      if (seen.has(entry)) {
        return;
      }
      seen.add(entry);
      if (token.preExistingEntries.has(entry) || consumedEntries.has(entry)) {
        return;
      }
      if (entry.name !== requestUrl || entry.initiatorType !== 'fetch') {
        return;
      }
      candidates.push(entry);
    };

    for (const entry of observedEntries) {
      consider(entry);
    }
    for (const entry of readExistingPerformanceEntries(getPerformance)) {
      consider(entry);
    }

    // 存在多条同地址新记录或无记录时无法确证归属本次请求，回退接收时刻
    if (candidates.length !== 1) {
      return undefined;
    }

    const entry = candidates[0];
    if (entry === undefined) {
      return undefined;
    }

    const responseStart = entry.responseStart;
    if (typeof responseStart !== 'number' || !Number.isFinite(responseStart) || responseStart <= 0) {
      return undefined;
    }

    if (responseStart < token.requestStartPerfNow || responseStart > receivePerfNow) {
      return undefined;
    }

    const { startTime, fetchStart, responseEnd } = entry;
    if (
      typeof startTime !== 'number' ||
      !Number.isFinite(startTime) ||
      startTime < token.requestStartPerfNow ||
      startTime > responseStart
    ) {
      return undefined;
    }

    if (
      fetchStart !== undefined &&
      (!Number.isFinite(fetchStart) || fetchStart < startTime || fetchStart > responseStart)
    ) {
      return undefined;
    }

    if (
      responseEnd !== undefined &&
      (!Number.isFinite(responseEnd) || responseEnd < responseStart || responseEnd > receivePerfNow)
    ) {
      return undefined;
    }

    const sampleReferenceMs = monotonicOrigin + responseStart;
    if (!Number.isFinite(sampleReferenceMs) || sampleReferenceMs > currentReferenceNow) {
      return undefined;
    }

    consumedEntries.add(entry);
    return { sampleReferenceMs, knownCached: entry.deliveryType === 'cache' };
  }

  return {
    start,
    stop,
    beginRequest,
    resolveResponseEvidence,
  };
}
