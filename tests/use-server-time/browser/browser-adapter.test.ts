import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebClockBundle } from '../../../packages/use-server-time/src/axios/index.js';
import {
  createBrowserPlatformController,
  SESSION_OFFSET_KEY,
} from '../../../packages/use-server-time/src/browser/index.js';
import type {
  BrowserDocumentLike,
  BrowserEnvironment,
  BrowserFetchInit,
  BrowserFetchResponseLike,
  BrowserLocationLike,
  BrowserPerformanceLike,
  BrowserPerformanceObserverLike,
  BrowserPerformanceObserverListLike,
  BrowserResourceEntryLike,
  BrowserServiceWorkerContainerLike,
  BrowserStorageLike,
} from '../../../packages/use-server-time/src/browser/index.js';
import type { MonotonicReading, ReferenceClock } from '../../../packages/use-server-time/src/core/index.js';

interface DeferredResponse {
  readonly input: string;
  readonly init: BrowserFetchInit | undefined;
  readonly resolve: (response: BrowserFetchResponseLike) => void;
  readonly reject: (reason: unknown) => void;
}

interface FakeBrowserHarness {
  readonly env: BrowserEnvironment;
  readonly documentListeners: Set<() => void>;
  readonly swListeners: Set<(event: unknown) => void>;
  readonly windowListeners: Set<(event: unknown) => void>;
  readonly sessionMap: Map<string, string>;
  readonly localMap: Map<string, string>;
  readonly sessionSetCalls: Array<{ key: string; value: string }>;
  readonly fetchCalls: Array<{ input: string; init: BrowserFetchInit | undefined }>;
  readonly abortControllers: AbortController[];
  readonly observerState: { created: number; disconnected: number };
  setVisibility(state: string): void;
  setBaseUri(uri: string): void;
  setWallNow(ms: number): void;
  advanceWall(ms: number): void;
  setPerfNow(ms: number): void;
  advancePerf(ms: number): void;
  setPerfFault(fault: 'none' | 'throw' | 'nan'): void;
  setSwController(controller: unknown): void;
  dispatchSwMessage(event: unknown): void;
  dispatchWindowMessage(event: unknown): void;
  setSessionStorageThrows(throws: boolean): void;
  setFetchHandler(handler: (input: string, init?: BrowserFetchInit) => Promise<BrowserFetchResponseLike>): void;
  createDeferredFetch(): DeferredResponse[];
  addResourceEntry(entry: BrowserResourceEntryLike): void;
}

function createFakeBrowserHarness(initialWallMs: number): FakeBrowserHarness {
  let wallMs = initialWallMs;
  let perfOrigin = initialWallMs;
  let perfNowMs = 0;
  let perfFault: 'none' | 'throw' | 'nan' = 'none';
  let visibilityState = 'visible';
  let baseUri = 'https://app.example.com/index.html';
  let swController: unknown = null;
  let sessionStorageThrows = false;

  const documentListeners = new Set<() => void>();
  const swListeners = new Set<(event: unknown) => void>();
  const windowListeners = new Set<(event: unknown) => void>();
  const sessionMap = new Map<string, string>();
  const localMap = new Map<string, string>();
  const sessionSetCalls: Array<{ key: string; value: string }> = [];
  const fetchCalls: Array<{ input: string; init: BrowserFetchInit | undefined }> = [];
  const abortControllers: AbortController[] = [];
  const resourceEntries: BrowserResourceEntryLike[] = [];
  const observerCallbacks = new Set<(list: BrowserPerformanceObserverListLike) => void>();
  const observerState = { created: 0, disconnected: 0 };

  let fetchHandler: (input: string, init?: BrowserFetchInit) => Promise<BrowserFetchResponseLike> = () =>
    Promise.reject(new Error('模拟校时请求失败'));

  const doc: BrowserDocumentLike = {
    get visibilityState(): string {
      return visibilityState;
    },
    get baseURI(): string {
      return baseUri;
    },
    addEventListener(type: string, listener: () => void): void {
      if (type === 'visibilitychange') {
        documentListeners.add(listener);
      }
    },
    removeEventListener(type: string, listener: () => void): void {
      if (type === 'visibilitychange') {
        documentListeners.delete(listener);
      }
    },
  };

  const loc: BrowserLocationLike = {
    get href(): string {
      return baseUri;
    },
    get origin(): string {
      return new URL(baseUri).origin;
    },
  };

  const storage: BrowserStorageLike = {
    getItem(key: string): string | null {
      if (sessionStorageThrows) {
        throw new Error('SecurityError');
      }
      const value = sessionMap.get(key);
      return value === undefined ? null : value;
    },
    setItem(key: string, value: string): void {
      if (sessionStorageThrows) {
        throw new Error('QuotaExceededError');
      }
      sessionSetCalls.push({ key, value });
      sessionMap.set(key, value);
    },
  };

  const perf: BrowserPerformanceLike = {
    get timeOrigin(): number {
      return perfOrigin;
    },
    now(): number {
      if (perfFault === 'throw') {
        throw new Error('performance.now failed');
      }
      if (perfFault === 'nan') {
        return Number.NaN;
      }
      return perfNowMs;
    },
    getEntriesByType(type: string): readonly BrowserResourceEntryLike[] {
      return type === 'resource' ? [...resourceEntries] : [];
    },
  };

  const sw: BrowserServiceWorkerContainerLike = {
    get controller(): unknown {
      return swController;
    },
    addEventListener(type: string, listener: (event: unknown) => void): void {
      if (type === 'message') {
        swListeners.add(listener);
      }
    },
    removeEventListener(type: string, listener: (event: unknown) => void): void {
      if (type === 'message') {
        swListeners.delete(listener);
      }
    },
  };

  const env: BrowserEnvironment = {
    getDocument: () => doc,
    getLocation: () => loc,
    getSessionStorage: () => {
      if (sessionStorageThrows) {
        throw new Error('SecurityError');
      }
      return storage;
    },
    getPerformance: () => perf,
    getServiceWorker: () => sw,
    createPerformanceObserver(
      callback: (list: BrowserPerformanceObserverListLike) => void,
    ): BrowserPerformanceObserverLike {
      observerState.created += 1;
      observerCallbacks.add(callback);
      return {
        observe(): void {},
        disconnect(): void {
          observerState.disconnected += 1;
          observerCallbacks.delete(callback);
        },
      };
    },
    fetch(input: string, init?: BrowserFetchInit): Promise<BrowserFetchResponseLike> {
      fetchCalls.push({ input, init });
      return fetchHandler(input, init);
    },
    createAbortController(): AbortController {
      const controller = new AbortController();
      abortControllers.push(controller);
      return controller;
    },
    wallNow: () => wallMs,
  };

  return {
    env,
    documentListeners,
    swListeners,
    windowListeners,
    sessionMap,
    localMap,
    sessionSetCalls,
    fetchCalls,
    abortControllers,
    observerState,
    setVisibility(state: string): void {
      visibilityState = state;
      for (const listener of Array.from(documentListeners)) {
        listener();
      }
    },
    setBaseUri(uri: string): void {
      baseUri = uri;
    },
    setWallNow(ms: number): void {
      wallMs = ms;
    },
    advanceWall(ms: number): void {
      wallMs += ms;
    },
    setPerfNow(ms: number): void {
      perfNowMs = ms;
    },
    advancePerf(ms: number): void {
      perfNowMs += ms;
    },
    setPerfFault(fault: 'none' | 'throw' | 'nan'): void {
      perfFault = fault;
    },
    setSwController(controller: unknown): void {
      swController = controller;
    },
    dispatchSwMessage(event: unknown): void {
      for (const listener of Array.from(swListeners)) {
        listener(event);
      }
    },
    dispatchWindowMessage(event: unknown): void {
      for (const listener of Array.from(windowListeners)) {
        listener(event);
      }
    },
    setSessionStorageThrows(throws: boolean): void {
      sessionStorageThrows = throws;
    },
    setFetchHandler(handler: (input: string, init?: BrowserFetchInit) => Promise<BrowserFetchResponseLike>): void {
      fetchHandler = handler;
    },
    createDeferredFetch(): DeferredResponse[] {
      const pending: DeferredResponse[] = [];
      fetchHandler = (input: string, init?: BrowserFetchInit): Promise<BrowserFetchResponseLike> =>
        new Promise<BrowserFetchResponseLike>((resolve, reject) => {
          pending.push({ input, init, resolve, reject });
        });
      return pending;
    },
    addResourceEntry(entry: BrowserResourceEntryLike): void {
      resourceEntries.push(entry);
      for (const cb of Array.from(observerCallbacks)) {
        cb({ getEntries: () => [entry] });
      }
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

describe('浏览器适配层：源包 4 场景复现与全生命周期验证（task 3.1）', () => {
  const BASE_TIME = Date.parse('2026-10-14T00:00:00.000Z');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('场景 1：校时请求失败后客户端兜底时间仍按秒推进，且不标记为可信校准', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock, internal } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);

    const release = platform.acquire();
    const unsub = publicClock.subscribe(() => {});

    for (let i = 0; i < 3; i += 1) {
      harness.advanceWall(1000);
      harness.advancePerf(1000);
      await vi.advanceTimersByTimeAsync(1000);
    }

    expect(harness.fetchCalls).toHaveLength(1);
    expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 3000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
    expect(internal.hasActiveTimer()).toBe(true);

    unsub();
    release();
    expect(internal.hasActiveTimer()).toBe(false);
  });

  it('场景 2：没有偏移量时恢复可见立即追上时间，并从恢复时刻重新每秒更新', () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);

    const release = platform.acquire();
    const unsub = publicClock.subscribe(() => {});

    harness.setVisibility('hidden');
    harness.advanceWall(30 * 60 * 1000);
    harness.advancePerf(30 * 60 * 1000);
    harness.setVisibility('visible');

    expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 30 * 60 * 1000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    harness.advanceWall(1000);
    harness.advancePerf(1000);
    vi.advanceTimersByTime(1000);
    expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 30 * 60 * 1000 + 1000);

    unsub();
    release();
  });

  it('场景 3：已有会话偏移量时恢复可见保留服务器时间，随后定时器继续推进', () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    harness.sessionMap.set(SESSION_OFFSET_KEY, '60000');
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);

    const release = platform.acquire();
    const unsub = publicClock.subscribe(() => {});

    expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 60_000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);

    harness.setVisibility('hidden');
    harness.advancePerf(30 * 60 * 1000);
    harness.setVisibility('visible');

    expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 30 * 60 * 1000 + 60_000);
    expect(vi.getTimerCount()).toBe(1);

    harness.advancePerf(1000);
    vi.advanceTimersByTime(1000);
    expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 30 * 60 * 1000 + 61_000);

    unsub();
    release();
  });

  it('场景 4：有偏移量时延迟执行的定时器按参考时钟重算，不累计漏掉的秒数', () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    harness.sessionMap.set(SESSION_OFFSET_KEY, '60000');
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);

    const release = platform.acquire();
    const unsub = publicClock.subscribe(() => {});

    harness.advancePerf(30 * 60 * 1000);
    vi.advanceTimersByTime(1000);
    expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 30 * 60 * 1000 + 60_000);

    unsub();
    release();
  });

  it('纯核心订阅不触发浏览器平台行为；末个框架退订释放浏览器资源且不误停核心订阅', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock, internal } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);

    const coreTicks: number[] = [];
    const unsubCore = publicClock.subscribe(() => {
      coreTicks.push(publicClock.getSnapshot().time);
    });
    await flushMicrotasks();

    expect(platform.isActive()).toBe(false);
    expect(harness.fetchCalls).toHaveLength(0);
    expect(harness.documentListeners.size).toBe(0);
    expect(harness.swListeners.size).toBe(0);
    expect(harness.observerState.created).toBe(0);
    expect(internal.hasActiveTimer()).toBe(true);

    const releaseFramework = platform.acquire();
    const unsubFramework = publicClock.subscribe(() => {});
    await flushMicrotasks();

    expect(platform.isActive()).toBe(true);
    expect(harness.documentListeners.size).toBe(1);
    expect(harness.swListeners.size).toBe(1);
    expect(harness.observerState.created).toBe(1);
    expect(harness.fetchCalls).toHaveLength(1);

    unsubFramework();
    releaseFramework();

    expect(platform.isActive()).toBe(false);
    expect(harness.documentListeners.size).toBe(0);
    expect(harness.swListeners.size).toBe(0);
    expect(harness.observerState.disconnected).toBe(1);
    expect(internal.hasActiveTimer()).toBe(true);

    harness.advanceWall(1000);
    harness.advancePerf(1000);
    vi.advanceTimersByTime(1000);
    expect(coreTicks.length).toBeGreaterThan(0);

    unsubCore();
    expect(internal.hasActiveTimer()).toBe(false);
  });

  it('核心订阅已运行 900ms 时首次 Web 激活立即追时，重入获取不重复启动或重排节拍', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const ticks: number[] = [];
    const unsubscribe = publicClock.subscribe(() => {
      ticks.push(publicClock.getSnapshot().time);
      if (ticks.length === 1) {
        const releaseNested = platform.acquire();
        releaseNested();
      }
    });
    harness.advanceWall(900);
    vi.advanceTimersByTime(900);
    expect(ticks).toEqual([]);
    const release = platform.acquire();
    expect(ticks).toEqual([BASE_TIME + 900]);
    expect(platform.getConsumerCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    await flushMicrotasks();
    expect(harness.fetchCalls).toHaveLength(1);
    expect(harness.observerState.created).toBe(1);

    harness.advanceWall(100);
    vi.advanceTimersByTime(100);
    expect(ticks).toEqual([BASE_TIME + 900, BASE_TIME + 1000]);
    release();
    expect(harness.documentListeners.size).toBe(0);
    expect(harness.swListeners.size).toBe(0);
    expect(harness.observerState.disconnected).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('会话偏移允许负值与显式 0，拒绝空白/十六进制/非有限/损坏值，且停读不删历史双键', () => {
    // 1. 允许负值
    {
      const harness = createFakeBrowserHarness(BASE_TIME);
      harness.sessionMap.set(SESSION_OFFSET_KEY, '-15000');
      const { publicClock } = createWebClockBundle();
      const platform = createBrowserPlatformController(publicClock, harness.env);
      const release = platform.acquire();
      expect(publicClock.now()).toBe(BASE_TIME - 15_000);
      expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
      release();
    }

    // 2. 允许显式 0
    {
      const harness = createFakeBrowserHarness(BASE_TIME);
      harness.sessionMap.set(SESSION_OFFSET_KEY, '0');
      const { publicClock, internal } = createWebClockBundle();
      const platform = createBrowserPlatformController(publicClock, harness.env);
      const release = platform.acquire();
      expect(internal.getOffset()).toBe(0);
      expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
      release();
    }

    // 3. 拒绝非法格式并验证历史双键停读且不删
    const badValues = ['', ' ', ' 100', '100 ', '0x10', '0b10', 'NaN', 'Infinity', '-Infinity', '"100"', '123abc'];
    for (const bad of badValues) {
      const harness = createFakeBrowserHarness(BASE_TIME);
      harness.sessionMap.set(SESSION_OFFSET_KEY, bad);
      harness.sessionMap.set('useServerTime.time', String(BASE_TIME + 999_000));
      harness.sessionMap.set('useServerTime.lastClientTime', String(BASE_TIME));
      harness.localMap.set('useServerTime.time', String(BASE_TIME + 888_000));
      harness.localMap.set('useServerTime.lastClientTime', String(BASE_TIME));

      const { publicClock, internal } = createWebClockBundle();
      const platform = createBrowserPlatformController(publicClock, harness.env);
      const release = platform.acquire();

      expect(internal.getOffset()).toBeUndefined();
      expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
      expect(harness.sessionMap.get('useServerTime.time')).toBe(String(BASE_TIME + 999_000));
      expect(harness.sessionMap.get('useServerTime.lastClientTime')).toBe(String(BASE_TIME));
      expect(harness.localMap.get('useServerTime.time')).toBe(String(BASE_TIME + 888_000));
      expect(harness.localMap.get('useServerTime.lastClientTime')).toBe(String(BASE_TIME));
      release();
    }
  });

  it('仅在有效实时校准且偏移变化时写入十进制 sessionStorage，存储异常静默容错', () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);

    const release = platform.acquire();
    expect(harness.sessionSetCalls).toHaveLength(0);

    expect(publicClock.syncByTimestamp(BASE_TIME + 5000)).toBe(true);
    expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '5000' }]);

    // 同一参考时刻以相同服务器时间重复校准：偏移未变化，不重复写入
    expect(publicClock.syncByTimestamp(BASE_TIME + 5000)).toBe(true);
    expect(harness.sessionSetCalls).toHaveLength(1);

    // 零偏移写入显式 '0'
    expect(publicClock.syncByTimestamp(BASE_TIME)).toBe(true);
    expect(harness.sessionSetCalls).toHaveLength(2);
    expect(harness.sessionSetCalls[1]).toEqual({ key: SESSION_OFFSET_KEY, value: '0' });

    // 存储异常静默容错，校时仍成功
    harness.setSessionStorageThrows(true);
    expect(publicClock.syncByTimestamp(BASE_TIME - 4000)).toBe(true);
    expect(publicClock.now()).toBe(BASE_TIME - 4000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);

    release();
  });

  it('首启已有实时校准免初始 HEAD，恢复期满采纳同源 404；缓存不免初始 HEAD 或覆盖实时样本', async () => {
    // A. 首启前已有实时校准：不覆盖缓存，跳过初始 HEAD，但恢复可见仍发 HEAD。
    {
      const harness = createFakeBrowserHarness(BASE_TIME);
      harness.sessionMap.set(SESSION_OFFSET_KEY, '999999');
      harness.setFetchHandler(async () => ({
        status: 404,
        url: 'https://app.example.com/favicon.ico?t=1',
        headers: { date: new Date(BASE_TIME + 12_000).toUTCString() },
      }));
      const { publicClock } = createWebClockBundle();
      const platform = createBrowserPlatformController(publicClock, harness.env);

      expect(publicClock.syncByTimestamp(BASE_TIME + 3000)).toBe(true);
      const release = platform.acquire();
      await flushMicrotasks();

      expect(harness.fetchCalls).toHaveLength(0);
      expect(publicClock.now()).toBe(BASE_TIME + 3000);
      expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);

      const initial = publicClock.getSnapshot();
      harness.setVisibility('hidden');
      harness.setVisibility('visible');
      await flushMicrotasks();

      expect(harness.fetchCalls).toHaveLength(1);
      expect(publicClock.getSnapshot()).toBe(initial);
      expect(harness.sessionSetCalls).toEqual([]);
      expect(harness.sessionMap.get(SESSION_OFFSET_KEY)).toBe('999999');

      harness.advancePerf(30_000);
      harness.setVisibility('hidden');
      harness.setVisibility('visible');
      await flushMicrotasks();
      expect(harness.fetchCalls.map(({ init }) => init?.method)).toEqual(['HEAD', 'HEAD']);
      expect(publicClock.now()).toBe(BASE_TIME + 12_000);
      expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);
      expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '-18000' }]);
      release();
    }

    // B. 仅有缓存不算实时校准，不跳过初始 HEAD
    {
      const harness = createFakeBrowserHarness(BASE_TIME);
      harness.sessionMap.set(SESSION_OFFSET_KEY, '4000');
      const { publicClock } = createWebClockBundle();
      const platform = createBrowserPlatformController(publicClock, harness.env);
      const release = platform.acquire();
      await flushMicrotasks();

      expect(harness.fetchCalls).toHaveLength(1);
      release();
    }
  });

  it('D4：激活后微任务前的新样本不免除初始请求，每次真正重启均补校', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const unsubscribe = publicClock.subscribe(() => {});
    for (const [index, offset] of [5000, 7000].entries()) {
      const release = platform.acquire();
      expect(publicClock.syncByTimestamp(BASE_TIME + offset)).toBe(true);
      await flushMicrotasks();
      expect(pending).toHaveLength(index + 1);
      expect(pending[index]?.init?.method).toBe('HEAD');
      expect(pending[index]?.init?.signal?.aborted).toBe(false);
      expect(harness.sessionMap.get(SESSION_OFFSET_KEY)).toBe(String(offset));
      release();
      expect(pending[index]?.init?.signal?.aborted).toBe(true);
    }

    const release = platform.acquire();
    await flushMicrotasks();
    expect(pending).toHaveLength(3);
    expect(pending[2]?.init?.signal?.aborted).toBe(false);
    release();
    expect(pending[2]?.init?.signal?.aborted).toBe(true);
    const releaseAgain = platform.acquire();
    await flushMicrotasks();
    expect(pending).toHaveLength(4);
    expect(pending[3]?.init?.signal?.aborted).toBe(false);
    pending[2]?.resolve({ headers: { date: new Date(BASE_TIME + 99_000).toUTCString() } });
    await flushMicrotasks();
    expect(publicClock.now()).toBe(BASE_TIME + 7000);
    expect(harness.sessionSetCalls).toHaveLength(2);
    harness.setVisibility('hidden');
    harness.setVisibility('visible');
    expect(pending).toHaveLength(4);
    expect(pending[3]?.init?.signal?.aborted).toBe(false);
    releaseAgain();
    expect(pending[3]?.init?.signal?.aborted).toBe(true);
    expect(harness.documentListeners.size).toBe(0);
    expect(harness.swListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D4：读取 HEAD 日期时末退并重订，旧响应不得写入新一代时钟或缓存', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    let release = platform.acquire();
    const notify = vi.fn();
    const unsubscribe = publicClock.subscribe(notify);
    const initial = publicClock.getSnapshot();
    await flushMicrotasks();
    const readDate = vi.fn(() => {
      release();
      release = platform.acquire();
      return new Date(BASE_TIME + 99_000).toUTCString();
    });
    pending[0]?.resolve({
      headers: {
        get date() {
          return readDate();
        },
      },
    });
    await flushMicrotasks();
    expect(readDate).toHaveBeenCalledTimes(1);
    expect(publicClock.getSnapshot()).toBe(initial);
    expect(notify).not.toHaveBeenCalled();
    expect(harness.sessionSetCalls).toHaveLength(0);
    expect(pending).toHaveLength(2);
    pending[1]?.resolve({ headers: { date: new Date(BASE_TIME + 10_000).toUTCString() } });
    await flushMicrotasks();
    expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 10_000, isRelativeAccurate: true });
    expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '10000' }]);
    expect(notify).toHaveBeenCalledTimes(1);
    release();
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['正常退出', 'abort', '移除可见性监听', '移除消息监听', 'disconnect', '读取响应头'])(
    'S12：%s 时同步重订，仅新一代可校准、恢复和释放资源',
    async (mode) => {
      const harness = createFakeBrowserHarness(BASE_TIME);
      const pending = harness.createDeferredFetch();
      const { publicClock } = createWebClockBundle();
      const doc = harness.env.getDocument?.();
      const sw = harness.env.getServiceWorker?.();
      const observe = harness.env.createPerformanceObserver;
      if (!doc || !sw || !observe) throw new Error('缺少受控浏览器环境');
      const source = {};
      harness.setSwController(source);
      const message = { source, data: { type: '/server-time', data: { time: BASE_TIME + 20_900 } } };
      let firstObserver: BrowserPerformanceObserverLike | undefined;
      harness.env.createPerformanceObserver = (callback) => {
        const observer = observe(callback);
        firstObserver ??= observer;
        return observer;
      };
      const platform = createBrowserPlatformController(publicClock, harness.env);
      const notify = vi.fn();
      const unsubscribeCore = publicClock.subscribe(notify);
      let release = platform.acquire();
      await flushMicrotasks();
      const [oldVisibility] = harness.documentListeners;
      const [oldMessage] = harness.swListeners;
      const first = pending[0];
      if (!first?.init?.signal || !oldVisibility || !oldMessage || !firstObserver) {
        throw new Error('首订资源不完整');
      }
      const restart = vi.fn(() => {
        release = platform.acquire();
      });
      if (mode === 'abort') {
        first.init.signal.addEventListener('abort', restart, { once: true });
      } else if (mode === '移除可见性监听') {
        const remove = doc.removeEventListener;
        vi.spyOn(doc, 'removeEventListener').mockImplementationOnce((type, listener) => {
          restart();
          remove(type, listener);
        });
      } else if (mode === '移除消息监听') {
        const remove = sw.removeEventListener;
        vi.spyOn(sw, 'removeEventListener').mockImplementationOnce((type, listener) => {
          restart();
          remove(type, listener);
        });
      } else if (mode === 'disconnect') {
        const disconnect = firstObserver.disconnect;
        vi.spyOn(firstObserver, 'disconnect').mockImplementationOnce(() => {
          restart();
          disconnect();
        });
      }
      const stale = publicClock.getSnapshot();
      if (mode !== '读取响应头') {
        release();
        if (mode === '正常退出') restart();
      }
      first.resolve({
        headers: {
          get Date() {
            if (mode === '读取响应头') {
              release();
              restart();
            }
            return new Date(BASE_TIME + 35_000).toUTCString();
          },
        },
      });
      await flushMicrotasks();
      expect(restart).toHaveBeenCalledTimes(1);
      expect(platform.getConsumerCount()).toBe(1);
      expect(pending).toHaveLength(2);
      if (mode !== '读取响应头') expect(first.init.signal.aborted).toBe(true);
      expect(pending[1]?.init?.signal?.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      expect(harness.documentListeners.size).toBe(1);
      expect(harness.documentListeners.has(oldVisibility)).toBe(false);
      expect(harness.swListeners.size).toBe(1);
      expect(harness.swListeners.has(oldMessage)).toBe(false);
      expect(harness.observerState).toEqual({ created: 2, disconnected: 1 });
      oldMessage(message);
      oldVisibility();
      expect(publicClock.getSnapshot()).toBe(stale);
      expect(notify).not.toHaveBeenCalled();
      expect(harness.sessionSetCalls).toEqual([]);

      pending[1]?.resolve({ headers: { Date: new Date(BASE_TIME + 12_000).toUTCString() } });
      await flushMicrotasks();
      expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '12000' }]);
      expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 12_000, isRelativeAccurate: true });
      harness.advanceWall(900);
      harness.advancePerf(900);
      vi.advanceTimersByTime(900);
      harness.setVisibility('hidden');
      harness.setVisibility('visible');
      expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 12_900);
      expect(pending).toHaveLength(3);
      expect(pending[2]?.init?.signal?.aborted).toBe(false);
      harness.dispatchSwMessage(message);
      expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 20_900);
      expect(notify).toHaveBeenCalledTimes(3);
      expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(['12000', '20000']);

      release();
      expect(pending[2]?.init?.signal?.aborted).toBe(true);
      expect(harness.documentListeners.size).toBe(0);
      expect(harness.swListeners.size).toBe(0);
      expect(harness.observerState).toEqual({ created: 2, disconnected: 2 });
      expect(vi.getTimerCount()).toBe(1);
      harness.advancePerf(1000);
      vi.advanceTimersByTime(1000);
      expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 21_900);
      expect(notify).toHaveBeenCalledTimes(4);
      expect(pending).toHaveLength(3);
      unsubscribeCore();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('S12：同步订退期间才校准不能取得首次豁免，部分释放不拆掉同批请求', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const first = platform.acquire();
    first();
    expect(publicClock.syncByTimestamp(BASE_TIME + 5000)).toBe(true);
    const second = platform.acquire();
    const third = platform.acquire();
    await flushMicrotasks();
    expect(pending).toHaveLength(1);
    second();
    expect(pending[0]?.init?.signal?.aborted).toBe(false);
    expect(harness.documentListeners.size).toBe(1);
    pending[0]?.resolve({ headers: { date: new Date(BASE_TIME + 9000).toUTCString() } });
    await flushMicrotasks();
    expect(publicClock.now()).toBe(BASE_TIME + 5000);
    expect(harness.sessionSetCalls).toEqual([]);
    harness.advancePerf(30_000);
    harness.setVisibility('hidden');
    harness.setVisibility('visible');
    expect(pending).toHaveLength(2);
    expect(pending[1]?.init?.signal?.aborted).toBe(false);
    pending[1]?.resolve({ headers: { date: new Date(BASE_TIME + 9000).toUTCString() } });
    await flushMicrotasks();
    expect(publicClock.now()).toBe(BASE_TIME + 9000);
    expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '-21000' }]);
    third();
    expect(harness.documentListeners.size).toBe(0);
  });

  it('S12：预校准追时失效后，批内新样本不能恢复首次豁免', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    let tick = 100;
    const referenceClock = {
      wallNow: () => BASE_TIME,
      readMonotonic: () => ({ origin: BASE_TIME, now: tick }),
    };
    const { publicClock } = createWebClockBundle({ referenceClock });
    const platform = createBrowserPlatformController(publicClock, { ...harness.env, referenceClock });
    expect(publicClock.syncByTimestamp(BASE_TIME + 1000)).toBe(true);
    tick = 50;
    const release = platform.acquire();
    const unsubscribe = publicClock.subscribe(() => {});
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
    expect(publicClock.syncByTimestamp(BASE_TIME + 2050)).toBe(true);
    await flushMicrotasks();
    expect(harness.fetchCalls).toHaveLength(1);
    expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '2000' }]);
    unsubscribe();
    release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S12：初始微任务执行前恢复请求已失败返回，不再重复发送', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const queue: Array<() => void> = [];
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, {
      ...harness.env,
      queueMicrotask: (callback) => queue.push(callback),
    });
    const release = platform.acquire();
    harness.setVisibility('hidden');
    harness.setVisibility('visible');
    await flushMicrotasks();
    expect(harness.fetchCalls).toHaveLength(1);
    expect(queue).toHaveLength(1);
    queue[0]?.();
    expect(harness.fetchCalls).toHaveLength(1);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
    harness.setVisibility('hidden');
    harness.setVisibility('visible');
    expect(harness.fetchCalls).toHaveLength(2);
    release();
  });

  it('S12：准备 HEAD 时同步末退并重订，只能发出新一代请求', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock } = createWebClockBundle();
    const first = new AbortController();
    const createController = vi
      .fn(() => new AbortController())
      .mockImplementationOnce(() => {
        release();
        release = platform.acquire();
        return first;
      });
    const platform = createBrowserPlatformController(publicClock, {
      ...harness.env,
      createAbortController: createController,
    });
    let release = platform.acquire();
    await flushMicrotasks();
    expect(createController).toHaveBeenCalledTimes(2);
    expect(first.signal.aborted).toBe(true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.init?.signal?.aborted).toBe(false);
    expect(pending[0]?.init?.signal).not.toBe(first.signal);
    release();
    expect(pending[0]?.init?.signal?.aborted).toBe(true);
    expect(harness.documentListeners.size).toBe(0);
    expect(harness.swListeners.size).toBe(0);
  });

  it.each([
    { mode: '显式毫秒保护', protectedSample: true },
    { mode: '同档日期', protectedSample: false },
  ])('S12：准备 HEAD 期间恢复且主动校准（$mode），以实际发出时点判序且只发一次', async ({ protectedSample }) => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock } = createWebClockBundle();
    const createController = vi
      .fn(() => new AbortController())
      .mockImplementationOnce(() => {
        harness.setVisibility('hidden');
        harness.setVisibility('visible');
        const calibrated = protectedSample
          ? publicClock.syncByTimestamp(BASE_TIME + 5000)
          : publicClock.syncByHeaders({ date: new Date(BASE_TIME + 5000).toUTCString() });
        expect(calibrated).toBe(true);
        return new AbortController();
      });
    const platform = createBrowserPlatformController(publicClock, {
      ...harness.env,
      createAbortController: createController,
    });
    const release = platform.acquire();
    await flushMicrotasks();
    expect(publicClock.now()).toBe(BASE_TIME + 5000);
    const prior = publicClock.getSnapshot();
    expect(createController).toHaveBeenCalledTimes(1);
    expect(pending).toHaveLength(1);
    pending[0]?.resolve({ headers: { date: new Date(BASE_TIME + 9000).toUTCString() } });
    await flushMicrotasks();
    expect(publicClock.now()).toBe(BASE_TIME + (protectedSample ? 5000 : 9000));
    if (protectedSample) expect(publicClock.getSnapshot()).toBe(prior);
    expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(protectedSample ? ['5000'] : ['5000', '9000']);
    expect(pending).toHaveLength(1);
    release();
  });

  it.each(['校准通知', '读取会话存储'])('S13：%s 时同步换代，旧持久化回调不得落盘', async (mode) => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock, internal } = createWebClockBundle();
    const storage = harness.env.getSessionStorage?.();
    const getStorage = vi.fn(() => storage);
    const platform = createBrowserPlatformController(publicClock, { ...harness.env, getSessionStorage: getStorage });
    const restart = vi.fn(() => {
      release();
      release = platform.acquire();
    });
    const unlisten = internal.onLiveCalibrated(() => {
      if (mode === '校准通知') restart();
    });
    let release = platform.acquire();
    await flushMicrotasks();
    if (mode === '读取会话存储') {
      getStorage.mockImplementationOnce(() => {
        restart();
        return storage;
      });
    }
    expect(publicClock.syncByTimestamp(BASE_TIME + 5000)).toBe(true);
    unlisten();
    await flushMicrotasks();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(harness.sessionSetCalls).toEqual([]);
    expect(publicClock.now()).toBe(BASE_TIME + 5000);
    expect(publicClock.syncByTimestamp(BASE_TIME + 7000)).toBe(true);
    expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '7000' }]);
    release();
    expect(publicClock.syncByTimestamp(BASE_TIME + 8000)).toBe(true);
    expect(harness.sessionSetCalls).toHaveLength(1);
  });

  it.each([
    { point: '取存储', samples: [3000], restart: false, writes: [3000], reads: 1 },
    { point: '取存储', samples: [9000, 5000], restart: false, writes: [5000], reads: 1 },
    { point: '取方法', samples: [9000], restart: false, writes: [9000], reads: 2 },
    { point: '取方法', samples: [5000], restart: false, writes: [5000], reads: 1 },
    { point: '取方法', samples: [5000], restart: true, writes: [], reads: 1 },
    { point: '写入中', samples: [5000], restart: false, writes: [5000], reads: 1 },
    { point: '写入中', samples: [7000, 9000], restart: false, writes: [5000, 9000], reads: 2 },
    { point: '写入中', samples: [9000], restart: true, writes: [5000, 9000], reads: 2 },
  ])(
    'S13：$point 重入 $samples，重订 $restart，按变化身份串行写入',
    async ({ point, samples, restart, writes, reads }) => {
      const harness = createFakeBrowserHarness(BASE_TIME);
      const { publicClock: clock, internal } = createWebClockBundle();
      const storage = harness.env.getSessionStorage?.();
      if (!storage) throw new Error('缺少受控存储');
      const seen: number[] = [];
      const accepted: boolean[] = [];
      let armed = false;
      let methodReads = 0;
      let writing = false;
      let overlapped = false;
      const reenter = (stage: string) => {
        if (!armed || point !== stage) return;
        armed = false;
        if (restart) {
          release();
          release = platform.acquire();
        }
        for (const ms of samples) accepted.push(clock.syncByTimestamp(BASE_TIME + ms));
        // 将外层函数的返回推迟 150ms，不能顺延最新样本的节拍。
        harness.advancePerf(150);
        harness.advanceWall(150);
        vi.advanceTimersByTime(150);
      };
      const wrapped: BrowserStorageLike = {
        getItem: (key) => storage.getItem(key),
        get setItem() {
          methodReads += 1;
          reenter('取方法');
          return function (this: BrowserStorageLike, key: string, value: string) {
            if (writing || this !== wrapped) overlapped = true;
            writing = true;
            reenter('写入中');
            storage.setItem(key, value);
            writing = false;
          };
        },
      };
      const platform = createBrowserPlatformController(clock, {
        ...harness.env,
        getSessionStorage() {
          reenter('取存储');
          return wrapped;
        },
      });
      let release = platform.acquire();
      const off = clock.subscribe(() => seen.push(clock.getSnapshot().time - BASE_TIME));
      await flushMicrotasks();
      armed = true;
      expect(clock.syncByTimestamp(BASE_TIME + 5000)).toBe(true);
      await flushMicrotasks();
      expect(accepted).toEqual(samples.map(() => true));
      expect(internal.getCalibrationSeq()).toBe(samples.length + 1);
      const expected = [5000, ...samples.filter((value, i) => value !== (samples[i - 1] ?? 5000))];
      const last = expected.at(-1) ?? 5000;
      expect(seen).toEqual(expected);
      expect(clock.getSnapshot()).toEqual({ time: BASE_TIME + last, isRelativeAccurate: true });
      expect(clock.now()).toBe(BASE_TIME + last + 150);
      expect(harness.sessionSetCalls).toEqual(
        writes.map((value) => ({ key: SESSION_OFFSET_KEY, value: String(value) })),
      );
      expect(methodReads).toBe(reads);
      expect(overlapped).toBe(false);
      expect(harness.fetchCalls).toHaveLength(restart ? 2 : 1);
      const resources = () => [
        vi.getTimerCount(),
        harness.documentListeners.size,
        harness.swListeners.size,
        harness.observerState.created - harness.observerState.disconnected,
      ];
      expect(resources()).toEqual([1, 1, 1, 1]);
      harness.advancePerf(850);
      harness.advanceWall(850);
      vi.advanceTimersByTime(849);
      expect(seen).toEqual(expected);
      vi.advanceTimersByTime(1);
      expect(seen).toEqual([...expected, last + 1000]);
      release();
      off();
      expect(resources()).toEqual([0, 0, 0, 0]);
    },
  );

  it.each(['末退', '失效', '无效样本'])('S13：取 setItem 时%s，仅当前有效的变化可以写入', (action) => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock: clock, internal } = createWebClockBundle();
    const storage = harness.env.getSessionStorage?.();
    if (!storage) throw new Error('缺少受控存储');
    const interrupt = vi.fn(() => {
      if (action === '末退') release();
      if (action === '失效') {
        harness.setPerfFault('throw');
        internal.refreshNow();
      }
      return clock.syncByTimestamp(Number.NaN);
    });
    const platform = createBrowserPlatformController(clock, {
      ...harness.env,
      getSessionStorage: () => ({
        getItem: (key) => storage.getItem(key),
        get setItem() {
          interrupt();
          return storage.setItem;
        },
      }),
    });
    const release = platform.acquire();
    expect(clock.syncByTimestamp(BASE_TIME + 5000)).toBe(true);
    expect(interrupt).toHaveReturnedWith(false);
    expect(internal.getCalibrationSeq()).toBe(1);
    const accurate = action !== '失效';
    expect(clock.getSnapshot()).toEqual({ time: BASE_TIME + (accurate ? 5000 : 0), isRelativeAccurate: accurate });
    expect(harness.sessionSetCalls.map((item) => item.value)).toEqual(action === '无效样本' ? ['5000'] : []);
    release();
    expect([harness.documentListeners.size, harness.swListeners.size, vi.getTimerCount()]).toEqual([0, 0, 0]);
  });

  it('S13：连续写入重入有界，宿主恢复后新校准仍可正常落盘', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock: clock } = createWebClockBundle();
    const storage = harness.env.getSessionStorage?.();
    if (!storage) throw new Error('缺少受控存储');
    let interfering = true;
    let calls = 0;
    const platform = createBrowserPlatformController(clock, {
      ...harness.env,
      getSessionStorage: () => ({
        getItem: (key) => storage.getItem(key),
        setItem(key, value) {
          calls += 1;
          // 旧实现也能停下，以调用次数辨别无界追写。
          if (interfering && calls < 100) clock.syncByTimestamp(BASE_TIME + 5000 + calls);
          storage.setItem(key, value);
        },
      }),
    });
    const release = platform.acquire();
    expect(clock.syncByTimestamp(BASE_TIME + 5000)).toBe(true);
    await flushMicrotasks();
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(100);
    expect(clock.now()).toBe(BASE_TIME + 5000 + calls);
    interfering = false;
    const stalled = calls;
    // 末次变化未被实际写入。干扰结束后的同偏移采纳可以承接一次，后续同值不重写。
    expect(clock.syncByTimestamp(BASE_TIME + 5000 + stalled)).toBe(true);
    expect(clock.syncByTimestamp(BASE_TIME + 5000 + stalled)).toBe(true);
    expect(calls).toBe(stalled + 1);
    expect(harness.sessionMap.get(SESSION_OFFSET_KEY)).toBe(String(5000 + stalled));
    const before = calls;
    expect(clock.syncByTimestamp(BASE_TIME + 1000)).toBe(true);
    expect(calls).toBe(before + 1);
    expect(harness.sessionMap.get(SESSION_OFFSET_KEY)).toBe('1000');
    release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S13：同值采纳承接通知期间尚未写入的偏移，随后按偏移而非显示值去重', () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock: clock, internal } = createWebClockBundle();
    const platform = createBrowserPlatformController(clock, harness.env);
    const release = platform.acquire();
    const repeat = vi.fn(() => clock.syncByTimestamp(BASE_TIME + 5000));
    const notify = vi.fn().mockImplementationOnce(repeat);
    const off = clock.subscribe(notify);
    expect(clock.syncByTimestamp(BASE_TIME + 5000)).toBe(true);
    expect(repeat).toHaveReturnedWith(true);
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(harness.sessionSetCalls.map((item) => item.value)).toEqual(['5000']);
    harness.advancePerf(200);
    expect(clock.syncByTimestamp(BASE_TIME + 5200)).toBe(true);
    expect(harness.sessionSetCalls).toHaveLength(1);
    const snapshot = clock.getSnapshot();
    harness.advancePerf(200);
    expect(clock.syncByTimestamp(BASE_TIME + 5200)).toBe(true);
    expect(clock.getSnapshot()).toBe(snapshot);
    expect(harness.sessionSetCalls.map((item) => item.value)).toEqual(['5000', '4800']);
    expect(notify).toHaveBeenCalledTimes(2);
    release();
    off();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['读存储', '读钟'])('S13：恢复缓存%s期间的主动校准立即持久化，首次 HEAD 仍发送', async (point) => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock: clock, internal } = createWebClockBundle();
    const perf = harness.env.getPerformance?.();
    if (!perf) throw new Error('缺少受控读钟');
    const calibrate = vi.fn(() => clock.syncByTimestamp(BASE_TIME + 9000));
    const storage = harness.env.getSessionStorage?.();
    if (!storage) throw new Error('缺少受控存储');
    vi.spyOn(storage, 'getItem').mockImplementationOnce(() => {
      if (point === '读存储') calibrate();
      else
        vi.spyOn(perf, 'now').mockImplementationOnce(() => {
          calibrate();
          return 0;
        });
      return '4000';
    });
    const platform = createBrowserPlatformController(clock, harness.env);
    const seen: number[] = [];
    const off = clock.subscribe(() => seen.push(clock.getSnapshot().time - BASE_TIME));
    const release = platform.acquire();
    await flushMicrotasks();
    expect(calibrate).toHaveReturnedWith(true);
    expect(clock.now()).toBe(BASE_TIME + 9000);
    expect(clock.getSnapshot()).toEqual({ time: BASE_TIME + 9000, isRelativeAccurate: true });
    expect(internal.hasLiveCalibration()).toBe(true);
    expect(seen).toEqual([9000]);
    expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '9000' }]);
    expect(harness.fetchCalls.map((call) => call.init?.method)).toEqual(['HEAD']);
    expect(vi.getTimerCount()).toBe(1);
    expect([harness.documentListeners.size, harness.swListeners.size]).toEqual([1, 1]);
    release();
    expect([harness.documentListeners.size, harness.swListeners.size]).toEqual([0, 0]);
    expect(harness.observerState).toEqual({ created: 1, disconnected: 1 });
    expect(vi.getTimerCount()).toBe(1);
    off();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S13：恢复缓存读钟时销毁，旧估值不得发布或启动资源', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock: clock, disposableClock, internal } = createWebClockBundle();
    const perf = harness.env.getPerformance?.();
    if (!perf) throw new Error('缺少受控读钟');
    harness.sessionMap.set(SESSION_OFFSET_KEY, '4000');
    const snapshot = clock.getSnapshot();
    vi.spyOn(perf, 'now').mockImplementationOnce(() => {
      disposableClock.dispose();
      return 0;
    });
    const platform = createBrowserPlatformController(clock, harness.env);
    const release = platform.acquire();
    await flushMicrotasks();
    expect(internal.isDisposed()).toBe(true);
    expect(clock.getSnapshot()).toBe(snapshot);
    expect(internal.getOffset()).toBeUndefined();
    expect(harness.sessionSetCalls).toEqual([]);
    expect(harness.fetchCalls).toEqual([]);
    expect(harness.observerState.created).toBe(0);
    expect([harness.documentListeners.size, harness.swListeners.size, vi.getTimerCount()]).toEqual([0, 0, 0]);
    release();
  });

  it('S13：模拟旧缓存恢复读钟期间换代，新代无实时样本也不能接收旧估值', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const { publicClock: clock, internal } = createWebClockBundle();
    const perf = harness.env.getPerformance?.();
    if (!perf) throw new Error('缺少受控读钟');
    harness.sessionMap.set(SESSION_OFFSET_KEY, '4000');
    // acquire 同步返回后才有释放句柄。保留原始实参（含激活校验），此时回放内部读钟。
    const capture = vi.spyOn(internal, 'applyCachedOffset').mockReturnValueOnce(false);
    const platform = createBrowserPlatformController(clock, harness.env);
    let release = platform.acquire();
    const args = capture.mock.calls[0];
    capture.mockRestore();
    if (!args) throw new Error('未进入会话恢复');
    harness.sessionMap.delete(SESSION_OFFSET_KEY);
    const notify = vi.fn();
    const off = clock.subscribe(notify);
    const restart = vi.fn(() => {
      release();
      release = platform.acquire();
      return 0;
    });
    vi.spyOn(perf, 'now').mockImplementationOnce(restart);
    expect(internal.applyCachedOffset(...args)).toBe(false);
    await flushMicrotasks();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(internal.hasLiveCalibration()).toBe(false);
    expect(clock.now()).toBe(BASE_TIME);
    expect(clock.getSnapshot()).toEqual({ time: BASE_TIME, isRelativeAccurate: false });
    expect(notify).not.toHaveBeenCalled();
    expect(harness.sessionSetCalls).toEqual([]);
    expect(harness.fetchCalls.map((call) => call.init?.method)).toEqual(['HEAD']);
    expect([harness.documentListeners.size, harness.swListeners.size, vi.getTimerCount()]).toEqual([1, 1, 1]);
    release();
    off();
    expect([harness.documentListeners.size, harness.swListeners.size, vi.getTimerCount()]).toEqual([0, 0, 0]);
    expect(harness.observerState.created).toBe(harness.observerState.disconnected);
  });

  it('S13：处理 SW 消息读取参考时钟时同步换代，旧样本失效且新消息正常生效', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const source = {};
    harness.setSwController(source);
    const message = (time: number) => ({ source, data: { type: '/server-time', data: { time } } });
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const performance = harness.env.getPerformance?.();
    if (!performance) throw new Error('缺少受控参考时钟');
    let release = platform.acquire();
    const notify = vi.fn();
    const unsubscribe = publicClock.subscribe(notify);
    const snapshot = publicClock.getSnapshot();
    await flushMicrotasks();
    vi.spyOn(performance, 'now').mockImplementationOnce(() => {
      release();
      release = platform.acquire();
      return 0;
    });
    harness.dispatchSwMessage(message(BASE_TIME + 35_000));
    await flushMicrotasks();
    expect(pending).toHaveLength(2);
    expect(pending[0]?.init?.signal?.aborted).toBe(true);
    expect(pending[1]?.init?.signal?.aborted).toBe(false);
    expect(publicClock.getSnapshot()).toBe(snapshot);
    expect(notify).not.toHaveBeenCalled();
    expect(harness.sessionSetCalls).toEqual([]);
    expect(harness.swListeners.size).toBe(1);
    harness.dispatchSwMessage(message(BASE_TIME + 12_000));
    expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 12_000, isRelativeAccurate: true });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '12000' }]);
    release();
    unsubscribe();
    expect(harness.swListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('S12：HEAD 解析后读取参考时钟期间出现主动样本，提交时仍须保护新值', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const release = platform.acquire();
    const notify = vi.fn();
    const unsubscribe = publicClock.subscribe(notify);
    await flushMicrotasks();
    const performance = harness.env.getPerformance?.();
    if (!performance) throw new Error('缺少受控参考时钟');
    const read = vi.spyOn(performance, 'now');
    const calibrate = vi.fn(() => publicClock.syncByTimestamp(BASE_TIME + 5000));
    pending[0]?.resolve({
      headers: {
        get Date() {
          read.mockImplementationOnce(() => {
            calibrate();
            return 0;
          });
          return new Date(BASE_TIME + 35_000).toUTCString();
        },
      },
    });
    await flushMicrotasks();
    expect(calibrate).toHaveReturnedWith(true);
    expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 5000, isRelativeAccurate: true });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(harness.sessionSetCalls).toEqual([{ key: SESSION_OFFSET_KEY, value: '5000' }]);
    expect(pending).toHaveLength(1);
    release();
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('微任务合并同步订退、同刻至多 1 个活跃请求、末退取消并废弃代次', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);

    // 1. 同步订阅后立刻退订：不发起任何请求
    const r0 = platform.acquire();
    r0();
    await flushMicrotasks();
    expect(harness.fetchCalls).toHaveLength(0);

    // 2. 活跃期间重复触发可见性恢复：同刻至多 1 个活跃请求
    const r1 = platform.acquire();
    await flushMicrotasks();
    expect(pending).toHaveLength(1);

    harness.setVisibility('hidden');
    harness.setVisibility('visible');
    expect(pending).toHaveLength(1);

    // 3. 末次释放立即 abort 并废弃代次，旧请求延迟回包不得污染时钟
    r1();
    expect(harness.abortControllers[0]?.signal.aborted).toBe(true);

    pending[0]?.resolve({
      status: 200,
      url: 'https://app.example.com/favicon.ico?t=1',
      headers: { date: new Date(BASE_TIME + 77_000).toUTCString() },
    });
    await flushMicrotasks();

    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
    expect(harness.sessionSetCalls).toHaveLength(0);
  });

  it('在途 HEAD 遇到显式校准：无时序证据不覆盖，时序更新也须经过保护', async () => {
    // A. 无 Resource Timing 证据：保留主动样本。
    {
      const harness = createFakeBrowserHarness(BASE_TIME);
      const pending = harness.createDeferredFetch();
      const { publicClock } = createWebClockBundle();
      const platform = createBrowserPlatformController(publicClock, harness.env);

      const release = platform.acquire();
      await flushMicrotasks();
      expect(pending).toHaveLength(1);

      harness.advancePerf(100);
      expect(publicClock.syncByTimestamp(BASE_TIME + 50_000)).toBe(true);

      harness.advancePerf(100);
      pending[0]?.resolve({
        status: 200,
        url: 'https://app.example.com/favicon.ico?t=1',
        headers: { date: new Date(BASE_TIME + 90_000).toUTCString() },
      });
      await flushMicrotasks();

      // 主动样本保持：offset = (BASE_TIME + 50_000) - (BASE_TIME + 100) = 49_900; 当前 perf=200 => BASE_TIME + 50_100
      expect(publicClock.now()).toBe(BASE_TIME + 50_100);
      release();
    }

    // B. 即使 responseStart 晚于主动校准，显式毫秒仍受保护。
    {
      const harness = createFakeBrowserHarness(BASE_TIME);
      const pending = harness.createDeferredFetch();
      const { publicClock } = createWebClockBundle();
      const platform = createBrowserPlatformController(publicClock, harness.env);

      const release = platform.acquire();
      await flushMicrotasks();
      expect(pending).toHaveLength(1);

      // 主动样本在 perf=100 采纳
      harness.advancePerf(100);
      expect(publicClock.syncByTimestamp(BASE_TIME + 50_000)).toBe(true);
      const manual = publicClock.getSnapshot();

      // 自动请求的 responseStart=150（晚于 100），在 perf=250 到达
      const fullUrl = new URL(pending[0]?.input ?? '', 'https://app.example.com/index.html').href;
      harness.addResourceEntry({
        name: fullUrl,
        initiatorType: 'fetch',
        startTime: 0,
        fetchStart: 10,
        responseStart: 150,
        responseEnd: 200,
      });
      harness.advancePerf(150);
      pending[0]?.resolve({
        status: 200,
        url: fullUrl,
        headers: { date: new Date(BASE_TIME + 80_000).toUTCString() },
      });
      await flushMicrotasks();

      expect(publicClock.now()).toBe(BASE_TIME + 50_150);
      expect(publicClock.getSnapshot()).toBe(manual);
      expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(['49900']);
      release();
    }
  });

  it.each(
    [
      { mode: '重定向无记录', entry: 'none', response: 'other', hasEvidence: false },
      { mode: '重定向目标另有请求', entry: 'other', response: 'other', hasEvidence: false },
      { mode: '重定向仅有原地址记录', entry: 'original', response: 'other', hasEvidence: false },
      { mode: '缺失响应地址', entry: 'original', response: 'missing', hasEvidence: false },
      { mode: '重定向回原地址', entry: 'original', response: 'redirected', hasEvidence: false },
      { mode: '原地址匹配且计时确实更新', entry: 'original', response: 'original', hasEvidence: true },
    ].flatMap((scenario) => [
      { ...scenario, protectedSample: true, quality: '显式毫秒', accept: false },
      { ...scenario, protectedSample: false, quality: '同档日期', accept: scenario.hasEvidence },
    ]),
  )('D6：$mode（$quality），核对主动样本、缓存和节拍', async ({ entry, response, protectedSample, accept }) => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const advance = (ms: number): void => {
      harness.advanceWall(ms);
      harness.advancePerf(ms);
      vi.advanceTimersByTime(ms);
    };
    advance(10);
    const release = platform.acquire();
    const notify = vi.fn();
    const unsubscribe = publicClock.subscribe(notify);
    await flushMicrotasks();
    const request = pending[0];
    if (!request) throw new Error('未发起 HEAD');
    expect(request.init?.method).toBe('HEAD');
    const original = new URL(request.input, 'https://app.example.com/').href;
    const other = 'https://app.example.com/common.ico';
    expect(original).not.toBe(other);
    advance(90);
    expect(
      protectedSample
        ? publicClock.syncByTimestamp(BASE_TIME + 50_000)
        : publicClock.syncByHeaders({ date: new Date(BASE_TIME + 50_000).toUTCString() }),
    ).toBe(true);
    const manual = publicClock.getSnapshot();
    expect(harness.sessionMap.get(SESSION_OFFSET_KEY)).toBe('49900');

    advance(150);
    if (entry !== 'none') {
      harness.addResourceEntry({
        name: entry === 'original' ? original : other,
        initiatorType: 'fetch',
        startTime: 120,
        fetchStart: 120,
        responseStart: 150,
        responseEnd: 160,
      });
    }
    request.resolve({
      url: response === 'missing' ? undefined : response === 'other' ? other : original,
      redirected: response === 'redirected',
      headers: { date: new Date(BASE_TIME + 80_000).toUTCString() },
    });
    await flushMicrotasks();
    const snapshot = publicClock.getSnapshot();
    expect(publicClock.now()).toBe(BASE_TIME + (accept ? 80_100 : 50_150));
    expect(snapshot.isRelativeAccurate).toBe(true);
    if (!accept) expect(snapshot).toBe(manual);
    expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(accept ? ['49900', '79850'] : ['49900']);
    expect(harness.sessionMap.get(SESSION_OFFSET_KEY)).toBe(accept ? '79850' : '49900');
    expect(vi.getTimerCount()).toBe(1);
    advance(accept ? 999 : 849);
    expect(publicClock.getSnapshot()).toBe(snapshot);
    expect(notify).toHaveBeenCalledTimes(accept ? 2 : 1);
    advance(1);
    expect(publicClock.getSnapshot()).toEqual({
      time: BASE_TIME + (accept ? 81_100 : 51_000),
      isRelativeAccurate: true,
    });
    expect(notify).toHaveBeenCalledTimes(accept ? 3 : 2);
    unsubscribe();
    release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('同源 HEAD 按已知请求起点跨秒收窄，只用首启和恢复两次请求', async () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock, internal } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    harness.setPerfNow(880);
    const release = platform.acquire();
    await flushMicrotasks();
    const first = pending[0];
    if (first === undefined) throw new Error('缺少首启 HEAD');
    harness.setPerfNow(899);
    first.resolve({ headers: { Date: new Date(BASE_TIME).toUTCString() } });
    await flushMicrotasks();
    expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME, isRelativeAccurate: true });
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(harness.sessionMap.get(SESSION_OFFSET_KEY)).toBe('-899');

    harness.setPerfNow(901);
    harness.setVisibility('hidden');
    harness.setVisibility('visible');
    const second = pending[1];
    if (second === undefined) throw new Error('缺少恢复 HEAD');
    expect(second.input).not.toBe(first.input);
    harness.setPerfNow(920);
    second.resolve({ headers: { Date: new Date(BASE_TIME + 1000).toUTCString() } });
    await flushMicrotasks();
    expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 1020, isRelativeAccurate: true });
    expect(publicClock.now()).toBe(BASE_TIME + 1020);
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(['-899', '100']);
    expect(harness.fetchCalls.map(({ init }) => init?.method)).toEqual(['HEAD', 'HEAD']);
    release();
    expect(harness.documentListeners.size).toBe(0);
    expect(harness.swListeners.size).toBe(0);
  });

  it.each([
    { mode: '发出至观察 999 毫秒', networkMs: 999, locallyHeldMs: 0, accept: true, cached: false },
    { mode: '发出至观察 1000 毫秒', networkMs: 1000, locallyHeldMs: 0, accept: false, cached: false },
    { mode: '观察至提交 999 毫秒', networkMs: 0, locallyHeldMs: 999, accept: true, cached: false },
    { mode: '观察至提交 1000 毫秒', networkMs: 0, locallyHeldMs: 1000, accept: false, cached: false },
    { mode: 'Age 为零', networkMs: 10, locallyHeldMs: 0, accept: false, cached: true },
  ])('首份 HEAD 响应：$mode', async ({ networkMs, locallyHeldMs, accept, cached }) => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock, internal } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const release = platform.acquire();
    const initial = publicClock.getSnapshot();
    await flushMicrotasks();
    const date = vi.fn(() => {
      harness.advancePerf(locallyHeldMs);
      return new Date(BASE_TIME + 10_000).toUTCString();
    });
    harness.advancePerf(networkMs);
    pending[0]?.resolve({
      headers: {
        ...(cached ? { Age: '0' } : {}),
        get Date() {
          return date();
        },
      },
    });
    await flushMicrotasks();
    expect(pending).toHaveLength(1);
    expect(date).toHaveBeenCalledTimes(cached ? 0 : 1);
    expect(internal.getCalibrationSeq()).toBe(accept ? 1 : 0);
    if (accept) {
      expect(publicClock.getSnapshot()).toEqual({
        time: BASE_TIME + 10_000 + locallyHeldMs,
        isRelativeAccurate: true,
      });
      expect(harness.sessionMap.get(SESSION_OFFSET_KEY)).toBe(String(10_000 - networkMs));
    } else {
      expect(publicClock.getSnapshot()).toBe(initial);
      expect(harness.sessionSetCalls).toEqual([]);
    }
    release();
  });

  it.each([
    { mode: '本次请求的缓存记录', matches: true },
    { mode: '另一请求的缓存记录', matches: false },
  ])('HEAD 缓存标记归属：$mode', async ({ matches }) => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const pending = harness.createDeferredFetch();
    const { publicClock, internal } = createWebClockBundle();
    const release = createBrowserPlatformController(publicClock, harness.env).acquire();
    const initial = publicClock.getSnapshot();
    await flushMicrotasks();
    const request = pending[0];
    if (request === undefined) throw new Error('缺少 HEAD');
    const url = new URL(request.input, 'https://app.example.com/index.html').href;
    harness.addResourceEntry({
      name: matches ? url : url + '&other=1',
      initiatorType: 'fetch',
      deliveryType: 'cache',
      startTime: 10,
      responseStart: 20,
      responseEnd: 30,
    });
    const readHeaders = vi.fn(() => ({ Date: new Date(BASE_TIME + 10_000).toUTCString() }));
    harness.setPerfNow(40);
    request.resolve({
      url,
      get headers() {
        return readHeaders();
      },
    });
    await flushMicrotasks();
    expect(pending).toHaveLength(1);
    expect(readHeaders).toHaveBeenCalledTimes(matches ? 0 : 1);
    expect(internal.getCalibrationSeq()).toBe(matches ? 0 : 1);
    if (matches) {
      expect(publicClock.getSnapshot()).toBe(initial);
      expect(harness.sessionSetCalls).toEqual([]);
    } else {
      expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 10_000, isRelativeAccurate: true });
      expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(['9960']);
    }
    release();
  });

  it('Service Worker 消息桥仅接受当前非空控制器与基准目录路径前缀的合法时间戳，停用普通 window 消息桥', () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    harness.setBaseUri('https://app.example.com/portal/sub/page.html');
    const controller = { id: 'active-sw' };
    const otherWorker = { id: 'other-sw' };

    const { publicClock } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const release = platform.acquire();

    // 1. controller 为 null：忽略
    harness.dispatchSwMessage({
      source: controller,
      data: { type: '/portal/sub/server-time', data: { time: BASE_TIME + 10_000 } },
    });
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);

    // 2. source 不是当前 controller：忽略
    harness.setSwController(controller);
    harness.dispatchSwMessage({
      source: otherWorker,
      data: { type: '/portal/sub/server-time', data: { time: BASE_TIME + 10_000 } },
    });
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);

    // 3. 路径前缀不匹配：忽略
    harness.dispatchSwMessage({
      source: controller,
      data: { type: '/server-time', data: { time: BASE_TIME + 10_000 } },
    });
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);

    // 4. 非法 data.time（字符串、0、负数、NaN）：忽略
    for (const invalidTime of ['1700000000000', 0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      harness.dispatchSwMessage({
        source: controller,
        data: { type: '/portal/sub/server-time', data: { time: invalidTime } },
      });
      expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
    }

    // 5. 普通 window 消息事件不会被监听或采纳
    harness.dispatchWindowMessage({
      source: controller,
      data: { type: '/portal/sub/server-time', data: { time: BASE_TIME + 20_000 } },
    });
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);

    // 6. 合法当前控制器消息：采纳并写入 sessionStorage
    harness.dispatchSwMessage({
      source: controller,
      data: { type: '/portal/sub/server-time', data: { time: BASE_TIME + 25_000 } },
    });
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);
    expect(publicClock.now()).toBe(BASE_TIME + 25_000);
    expect(harness.sessionMap.get(SESSION_OFFSET_KEY)).toBe('25000');

    release();
  });

  it('SW 合法小数毫秒在显式保护内不采纳，截止后出现的新消息可采纳', () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const controller = {};
    harness.setSwController(controller);
    const { publicClock, internal } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const release = platform.acquire();
    expect(publicClock.syncByTimestamp(BASE_TIME + 5000)).toBe(true);
    const explicit = publicClock.getSnapshot();
    const send = (): void =>
      harness.dispatchSwMessage({
        source: controller,
        data: { type: '/server-time', data: { time: BASE_TIME + 35_000.5 } },
      });
    harness.advancePerf(29_999);
    send();
    expect(publicClock.getSnapshot()).toBe(explicit);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(['5000']);
    expect(publicClock.now()).toBe(BASE_TIME + 34_999);
    harness.advancePerf(1);
    send();
    expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 35_000.5, isRelativeAccurate: true });
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(['5000', '5000.5']);
    release();
    expect(harness.swListeners.size).toBe(0);
  });

  it('SW 临时毫秒仅由同控制器和消息类型的更大下界更新，固定截止不续期', () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const controller = {};
    const other = {};
    harness.setSwController(controller);
    const { publicClock, internal } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const release = platform.acquire();
    const send = (source: object, type: string, time: number): void =>
      harness.dispatchSwMessage({ source, data: { type, data: { time: BASE_TIME + time } } });
    send(controller, '/server-time', 10_000);
    harness.advancePerf(10);
    send(controller, '/server-time', 20_010);
    expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 20_010, isRelativeAccurate: true });
    const current = publicClock.getSnapshot();
    harness.setSwController(other);
    send(other, '/server-time', 30_010);
    expect(publicClock.getSnapshot()).toBe(current);
    harness.setSwController(controller);
    harness.setBaseUri('https://app.example.com/other/index.html');
    send(controller, '/other/server-time', 40_010);
    expect(publicClock.getSnapshot()).toBe(current);
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(['10000', '20000']);
    harness.advancePerf(29_990);
    send(controller, '/other/server-time', 40_000);
    expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 40_000, isRelativeAccurate: true });
    expect(internal.getCalibrationSeq()).toBe(3);
    expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(['10000', '20000', '10000']);
    release();
  });

  it('SW 读取消息可同步递归并换控制器，旧消息失效且新控制器消息可采纳', () => {
    const harness = createFakeBrowserHarness(BASE_TIME);
    const oldController = {};
    const newController = {};
    harness.setSwController(oldController);
    const { publicClock, internal } = createWebClockBundle();
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const release = platform.acquire();
    const initial = publicClock.getSnapshot();
    const readData = vi.fn(() => {
      harness.dispatchSwMessage(message);
      harness.setSwController(newController);
      return { type: '/server-time', data: { time: BASE_TIME + 30_000 } };
    });
    const message = {
      source: oldController,
      get data() {
        return readData();
      },
    };
    harness.dispatchSwMessage(message);
    expect(readData).toHaveBeenCalledTimes(1);
    expect(publicClock.getSnapshot()).toBe(initial);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(harness.sessionSetCalls).toEqual([]);
    harness.dispatchSwMessage({
      source: newController,
      data: { type: '/server-time', data: { time: BASE_TIME + 15_000 } },
    });
    expect(publicClock.getSnapshot()).toEqual({ time: BASE_TIME + 15_000, isRelativeAccurate: true });
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(harness.sessionSetCalls.map(({ value }) => value)).toEqual(['15000']);
    release();
  });

  it('首启切换参考系保持已有估值连续，本地时钟跳变不影响单调推算，单调时钟失效/倒退降级不写坏缓存', () => {
    let initialWall = BASE_TIME;
    const wallOnlyClock: ReferenceClock = {
      wallNow: () => initialWall,
      readMonotonic: (): MonotonicReading | undefined => undefined,
    };

    const harness = createFakeBrowserHarness(BASE_TIME);
    harness.setPerfNow(500);
    const { publicClock, internal } = createWebClockBundle({ referenceClock: wallOnlyClock });

    // 首启前在纯壁钟模式下完成校准
    expect(publicClock.syncByTimestamp(BASE_TIME + 10_000)).toBe(true);
    expect(internal.isMonotonicActive()).toBe(false);
    expect(publicClock.now()).toBe(BASE_TIME + 10_000);

    // 首启切换到浏览器单调时钟参考系：估值必须连续无跳变
    const platform = createBrowserPlatformController(publicClock, harness.env);
    const release = platform.acquire();
    const unsub = publicClock.subscribe(() => {});

    expect(internal.isMonotonicActive()).toBe(true);
    expect(publicClock.now()).toBe(BASE_TIME + 10_000);

    // 本地系统时钟跳变 +1 小时，单调时钟只推进 1 秒：服务器时间估值仍只推进 1 秒
    initialWall += 3_600_000;
    harness.advanceWall(3_600_000);
    harness.advancePerf(1000);
    vi.advanceTimersByTime(1000);
    expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 11_000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);

    // 单调时钟倒退（从 1500 退到 1200）：下次发布作废旧锚点、回退本地时间、降为 false 且不写坏缓存
    const writesBeforeFault = harness.sessionSetCalls.length;
    harness.setPerfNow(1200);
    vi.advanceTimersByTime(1000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
    expect(publicClock.getSnapshot().time).toBe(BASE_TIME + 3_600_000);
    expect(harness.sessionSetCalls.length).toBe(writesBeforeFault);

    // 重新校准后模拟单调时钟抛错失效：同样降级且不写坏缓存
    harness.setPerfNow(2000);
    expect(publicClock.syncByTimestamp(BASE_TIME + 3_650_000)).toBe(true);
    const writesAfterRecalibrate = harness.sessionSetCalls.length;
    harness.setPerfFault('throw');
    vi.advanceTimersByTime(1000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
    expect(harness.sessionSetCalls.length).toBe(writesAfterRecalibrate);

    unsub();
    release();
  });
});
