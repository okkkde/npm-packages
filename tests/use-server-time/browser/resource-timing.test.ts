import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebClockBundle } from '../../../packages/use-server-time/src/axios/index.js';
import {
  createBrowserPlatformController,
  createResourceTimingTracker,
} from '../../../packages/use-server-time/src/browser/index.js';
import type {
  BrowserDocumentLike,
  BrowserEnvironment,
  BrowserFetchResponseLike,
  BrowserLocationLike,
  BrowserPerformanceLike,
  BrowserPerformanceObserverLike,
  BrowserPerformanceObserverListLike,
  BrowserResourceEntryLike,
} from '../../../packages/use-server-time/src/browser/index.js';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

interface ResourceTimingScenario {
  readonly perfOrigin: number;
  readonly requestStartPerf: number;
  readonly receivePerf: number;
  readonly serverDateMs: number;
  readonly preExistingEntries?: readonly BrowserResourceEntryLike[];
  readonly newEntriesDuringRequest?: (fullUrl: string) => readonly BrowserResourceEntryLike[];
  readonly responseUrlOverride?: (fullUrl: string) => string;
}

async function runFaviconTimingScenario(scenario: ResourceTimingScenario): Promise<{
  calibratedNow: number;
  accurate: boolean;
}> {
  let perfNow = scenario.requestStartPerf;
  const entries: BrowserResourceEntryLike[] = [...(scenario.preExistingEntries ?? [])];
  const hooks: {
    observerCallback: ((list: BrowserPerformanceObserverListLike) => void) | undefined;
    resolveFetch: ((value: BrowserFetchResponseLike) => void) | undefined;
  } = {
    observerCallback: undefined,
    resolveFetch: undefined,
  };
  let requestedInput = '';

  const doc: BrowserDocumentLike = {
    visibilityState: 'visible',
    baseURI: 'https://app.example.com/index.html',
    addEventListener(): void {},
    removeEventListener(): void {},
  };

  const loc: BrowserLocationLike = {
    href: 'https://app.example.com/index.html',
    origin: 'https://app.example.com',
  };

  const perf: BrowserPerformanceLike = {
    timeOrigin: scenario.perfOrigin,
    now: () => perfNow,
    getEntriesByType: (type: string) => (type === 'resource' ? [...entries] : []),
  };

  const env: BrowserEnvironment = {
    getDocument: () => doc,
    getLocation: () => loc,
    getSessionStorage: () => undefined,
    getPerformance: () => perf,
    getServiceWorker: () => undefined,
    createPerformanceObserver(
      callback: (list: BrowserPerformanceObserverListLike) => void,
    ): BrowserPerformanceObserverLike {
      hooks.observerCallback = callback;
      return {
        observe(): void {},
        disconnect(): void {
          hooks.observerCallback = undefined;
        },
      };
    },
    fetch(input: string): Promise<BrowserFetchResponseLike> {
      requestedInput = input;
      return new Promise<BrowserFetchResponseLike>((resolve) => {
        hooks.resolveFetch = resolve;
      });
    },
    wallNow: () => scenario.perfOrigin + perfNow,
  };

  const { publicClock } = createWebClockBundle();
  const platform = createBrowserPlatformController(publicClock, env);
  const release = platform.acquire();
  await flushMicrotasks();

  const fullUrl = new URL(requestedInput, loc.href).href;
  const produced = scenario.newEntriesDuringRequest ? scenario.newEntriesDuringRequest(fullUrl) : [];
  if (produced.length > 0) {
    entries.push(...produced);
    hooks.observerCallback?.({ getEntries: () => produced });
  }

  perfNow = scenario.receivePerf;
  const responseUrl = scenario.responseUrlOverride ? scenario.responseUrlOverride(fullUrl) : fullUrl;
  hooks.resolveFetch?.({
    status: 200,
    url: responseUrl,
    headers: {
      date: new Date(scenario.serverDateMs).toUTCString(),
    },
  });
  await flushMicrotasks();

  const result = {
    calibratedNow: publicClock.now(),
    accurate: publicClock.getSnapshot().isRelativeAccurate,
  };
  release();
  return result;
}

describe('Resource Timing 精确补偿与缺证据回退验证（task 3.2）', () => {
  const ORIGIN = Date.parse('2026-10-14T00:00:00.000Z');
  const SERVER_DATE = ORIGIN + 60_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(ORIGIN);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('确证同一请求且完整地址匹配、有效非零、未超当前时刻时，按 responseStart 补偿接收延迟', async () => {
    const result = await runFaviconTimingScenario({
      perfOrigin: ORIGIN,
      requestStartPerf: 100,
      receivePerf: 350,
      serverDateMs: SERVER_DATE,
      newEntriesDuringRequest: (fullUrl) => [
        {
          name: fullUrl,
          initiatorType: 'fetch',
          startTime: 100,
          fetchStart: 105,
          responseStart: 150,
          responseEnd: 300,
        },
      ],
    });

    expect(result.accurate).toBe(true);
    // 补偿 receivePerf(350) - responseStart(150) = 200ms
    expect(result.calibratedNow).toBe(SERVER_DATE + 200);
  });

  it('D6：无主动样本时同源重定向仍采纳 Date，目标地址的其他计时不参与补偿', async () => {
    const destination = 'https://app.example.com/common.ico';
    const result = await runFaviconTimingScenario({
      perfOrigin: ORIGIN,
      requestStartPerf: 100,
      receivePerf: 350,
      serverDateMs: SERVER_DATE,
      responseUrlOverride: () => destination,
      newEntriesDuringRequest: () => [
        { name: destination, initiatorType: 'fetch', startTime: 120, responseStart: 150, responseEnd: 160 },
      ],
    });
    expect(result).toEqual({ calibratedNow: SERVER_DATE, accurate: true });
  });

  it.each([
    { mode: '缺少发起源', fields: { initiatorType: undefined } },
    { mode: '缺少起始时间', fields: { startTime: undefined } },
    { mode: '结束时间晚于接收时刻', fields: { responseEnd: 351 } },
  ])('D6：完整地址匹配但$mode，回退接收时刻', async ({ fields }) => {
    const result = await runFaviconTimingScenario({
      perfOrigin: ORIGIN,
      requestStartPerf: 100,
      receivePerf: 350,
      serverDateMs: SERVER_DATE,
      newEntriesDuringRequest: (name) => [
        { name, initiatorType: 'fetch', startTime: 100, responseStart: 150, responseEnd: 300, ...fields },
      ],
    });
    expect(result).toEqual({ calibratedNow: SERVER_DATE, accurate: true });
  });

  it('同路径前缀（更长或更短 URL）不匹配，回退接收时刻', async () => {
    const result = await runFaviconTimingScenario({
      perfOrigin: ORIGIN,
      requestStartPerf: 100,
      receivePerf: 350,
      serverDateMs: SERVER_DATE,
      newEntriesDuringRequest: (fullUrl) => [
        {
          name: `${fullUrl}&extra=1`,
          initiatorType: 'fetch',
          startTime: 100,
          responseStart: 150,
          responseEnd: 300,
        },
        {
          name: 'https://app.example.com/favicon.ico',
          initiatorType: 'fetch',
          startTime: 100,
          responseStart: 150,
          responseEnd: 300,
        },
      ],
    });

    expect(result.accurate).toBe(true);
    expect(result.calibratedNow).toBe(SERVER_DATE);
  });

  it('历史同地址记录被排除，回退接收时刻', async () => {
    const fixedUrl = 'https://app.example.com/favicon.ico?fixed=1';
    const result = await runFaviconTimingScenario({
      perfOrigin: ORIGIN,
      requestStartPerf: 200,
      receivePerf: 400,
      serverDateMs: SERVER_DATE,
      preExistingEntries: [
        {
          name: fixedUrl,
          initiatorType: 'fetch',
          startTime: 50,
          responseStart: 100,
          responseEnd: 150,
        },
      ],
      responseUrlOverride: () => fixedUrl,
    });

    expect(result.accurate).toBe(true);
    expect(result.calibratedNow).toBe(SERVER_DATE);
  });

  it('并发乱序（同地址多条新记录或早于本次发起的记录）无法确证归属，回退接收时刻', async () => {
    // 1. 同一窗口内出现两条相同完整地址的新记录
    const duplicated = await runFaviconTimingScenario({
      perfOrigin: ORIGIN,
      requestStartPerf: 100,
      receivePerf: 350,
      serverDateMs: SERVER_DATE,
      newEntriesDuringRequest: (fullUrl) => [
        {
          name: fullUrl,
          initiatorType: 'fetch',
          startTime: 105,
          responseStart: 150,
          responseEnd: 220,
        },
        {
          name: fullUrl,
          initiatorType: 'fetch',
          startTime: 110,
          responseStart: 200,
          responseEnd: 300,
        },
      ],
    });
    expect(duplicated.accurate).toBe(true);
    expect(duplicated.calibratedNow).toBe(SERVER_DATE);

    // 2. 只有一条新完成记录但其 startTime 早于本次请求发起时刻（更早并发请求晚到）
    const earlierStarted = await runFaviconTimingScenario({
      perfOrigin: ORIGIN,
      requestStartPerf: 100,
      receivePerf: 350,
      serverDateMs: SERVER_DATE,
      newEntriesDuringRequest: (fullUrl) => [
        {
          name: fullUrl,
          initiatorType: 'fetch',
          startTime: 40,
          responseStart: 150,
          responseEnd: 300,
        },
      ],
    });
    expect(earlierStarted.accurate).toBe(true);
    expect(earlierStarted.calibratedNow).toBe(SERVER_DATE);
  });

  it('缺少跨域授权（TAO 缺失导致 responseStart 为 0）回退接收时刻', async () => {
    const result = await runFaviconTimingScenario({
      perfOrigin: ORIGIN,
      requestStartPerf: 100,
      receivePerf: 350,
      serverDateMs: SERVER_DATE,
      newEntriesDuringRequest: (fullUrl) => [
        {
          name: fullUrl,
          initiatorType: 'fetch',
          startTime: 100,
          fetchStart: 102,
          responseStart: 0,
          responseEnd: 300,
        },
      ],
    });

    expect(result.accurate).toBe(true);
    expect(result.calibratedNow).toBe(SERVER_DATE);
  });

  it('responseStart 为零值或负值时回退接收时刻', async () => {
    for (const invalidStart of [0, -10, Number.NaN]) {
      const result = await runFaviconTimingScenario({
        perfOrigin: ORIGIN,
        requestStartPerf: 100,
        receivePerf: 350,
        serverDateMs: SERVER_DATE,
        newEntriesDuringRequest: (fullUrl) => [
          {
            name: fullUrl,
            initiatorType: 'fetch',
            startTime: 100,
            responseStart: invalidStart,
            responseEnd: 300,
          },
        ],
      });

      expect(result.accurate).toBe(true);
      expect(result.calibratedNow).toBe(SERVER_DATE);
    }
  });

  it('未来时刻（responseStart 超过接收时刻或合成参考超过当前时刻）回退接收时刻', async () => {
    const result = await runFaviconTimingScenario({
      perfOrigin: ORIGIN,
      requestStartPerf: 100,
      receivePerf: 350,
      serverDateMs: SERVER_DATE,
      newEntriesDuringRequest: (fullUrl) => [
        {
          name: fullUrl,
          initiatorType: 'fetch',
          startTime: 100,
          responseStart: 500,
          responseEnd: 550,
        },
      ],
    });

    expect(result.accurate).toBe(true);
    expect(result.calibratedNow).toBe(SERVER_DATE);
  });

  it('非 fetch 发起源（如 link/img）与 Safari 旧式 entryTypes 回落均正确处理', () => {
    const entries: BrowserResourceEntryLike[] = [
      {
        name: 'https://app.example.com/favicon.ico?t=1&r=1',
        initiatorType: 'link',
        startTime: 10,
        responseStart: 20,
      },
    ];
    let fallbackUsed = false;
    const tracker = createResourceTimingTracker(
      () => ({
        timeOrigin: ORIGIN,
        now: () => 50,
        getEntriesByType: () => entries,
      }),
      () => ({
        observe(options): void {
          if (options.type === 'resource') {
            throw new Error('unsupported buffered type');
          }
          if (options.entryTypes?.includes('resource')) {
            fallbackUsed = true;
          }
        },
        disconnect(): void {},
      }),
    );

    tracker.start();
    expect(fallbackUsed).toBe(true);

    const token = tracker.beginRequest('https://app.example.com/favicon.ico?t=1&r=1', 50);
    // 发起新记录但 initiatorType 为 'img'：忽略
    entries.push({
      name: 'https://app.example.com/favicon.ico?t=1&r=1',
      initiatorType: 'img',
      startTime: 55,
      responseStart: 60,
    });
    expect(
      tracker.resolveSampleReferenceMs(token, 'https://app.example.com/favicon.ico?t=1&r=1', 100, ORIGIN, ORIGIN + 100),
    ).toBeUndefined();
    tracker.stop();
  });
});
