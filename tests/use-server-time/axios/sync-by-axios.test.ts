import axios, { AxiosHeaders } from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebClockBundle, createWebServerTime } from '../../../packages/use-server-time/src/axios/index.js';
import type { AxiosLike } from '../../../packages/use-server-time/src/axios/index.js';
import { getCoreClockInternal } from '../../../packages/use-server-time/src/core/index.js';
import type { ReferenceClock } from '../../../packages/use-server-time/src/core/index.js';

function createFixedClock(wallMs: number): ReferenceClock {
  return {
    wallNow: () => wallMs,
    readMonotonic: () => ({ origin: wallMs, now: 0 }),
  };
}

function createResponse(
  config: InternalAxiosRequestConfig,
  headers: Record<string, string>,
  data: unknown = { ok: true },
  status = 200,
): AxiosResponse {
  return {
    data,
    status,
    statusText: 'OK',
    headers: new AxiosHeaders(headers),
    config,
  };
}

function createInterceptorHost() {
  // 保留已捕获的回调，模拟解绑前已进入响应链的请求。
  const callbacks: Array<<R>(response: R) => R> = [];
  const manager = {
    use(fulfilled: <R>(response: R) => R) {
      return callbacks.push(fulfilled) - 1;
    },
    eject: vi.fn((_id: number) => {}),
  };
  function latest() {
    const callback = callbacks.at(-1);
    if (callback === undefined) {
      throw new Error('未安装响应拦截器');
    }
    return callback;
  }
  return { manager, client: { interceptors: { response: manager } }, callbacks, latest };
}

describe('Axios 响应拦截器自动校时 syncByAxios（2.3）', () => {
  const baseMs = Date.parse('2026-10-14T00:00:00.000Z');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(baseMs);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('直接接收真实 axios.create() 函数型实例，自动校时且零额外请求和零定时器', async () => {
    const adapterSpy = vi.fn<AxiosAdapter>(async (config) =>
      createResponse(config, {
        Date: 'Wed, 14 Oct 2026 00:02:00 GMT',
        'Content-Length': '256',
      }),
    );
    const client = axios.create({ adapter: adapterSpy });

    const { publicClock, internal } = createWebClockBundle({
      referenceClock: createFixedClock(baseMs),
    });

    // 绑定本身零请求、零定时器
    const unbind = publicClock.syncByAxios(client);
    expect(adapterSpy).toHaveBeenCalledTimes(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(internal.hasActiveTimer()).toBe(false);

    // 发起真实请求，返回原响应对象并自动校时
    const response = await client.get('/ping');
    expect(adapterSpy).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(response.data).toEqual({ ok: true });
    expect(publicClock.getSnapshot()).toEqual({
      time: Date.parse('2026-10-14T00:02:00.000Z'),
      isRelativeAccurate: true,
    });
    expect(vi.getTimerCount()).toBe(0);

    // 解绑后再发请求不再校时
    unbind();
    adapterSpy.mockImplementationOnce(async (config) =>
      createResponse(config, { Date: 'Wed, 14 Oct 2026 00:10:00 GMT' }),
    );
    await client.get('/after-unbind');
    expect(publicClock.now()).toBe(Date.parse('2026-10-14T00:02:00.000Z'));
  });

  it('重复绑定共享一份回调，不同实例与不同时钟相互独立，独立实例 dispose() 自动解绑', async () => {
    let useCalls = 0;
    const clientA = axios.create({
      adapter: async (config) => createResponse(config, { Date: 'Wed, 14 Oct 2026 00:03:00 GMT' }),
    });
    const clientB = axios.create({
      adapter: async (config) => createResponse(config, { Date: 'Wed, 14 Oct 2026 00:07:00 GMT' }),
    });

    const originalUse = clientA.interceptors.response.use.bind(clientA.interceptors.response);
    clientA.interceptors.response.use = (onFulfilled, onRejected) => {
      useCalls += 1;
      return originalUse(onFulfilled, onRejected);
    };

    const clock1 = createWebServerTime({ referenceClock: createFixedClock(baseMs) });
    const clock2 = createWebServerTime({ referenceClock: createFixedClock(baseMs) });

    // 同一时钟对 clientA 重复绑定只安装一次
    const unbindA1 = clock1.syncByAxios(clientA);
    const unbindA2 = clock1.syncByAxios(clientA);
    expect(useCalls).toBe(1);

    // 同一时钟可绑定不同实例 clientB；另一时钟也可独立绑定 clientA
    const unbindB = clock1.syncByAxios(clientB);
    const unbindClock2 = clock2.syncByAxios(clientA);
    expect(useCalls).toBe(2);

    // 重复释放 unbindA1 幂等，不影响 unbindA2
    unbindA1();
    unbindA1();
    await clientA.get('/still-active');
    expect(clock1.now()).toBe(Date.parse('2026-10-14T00:03:00.000Z'));
    expect(clock2.now()).toBe(Date.parse('2026-10-14T00:03:00.000Z'));

    // clientB 也能独立更新 clock1
    await clientB.get('/from-b');
    expect(clock1.now()).toBe(Date.parse('2026-10-14T00:07:00.000Z'));
    expect(clock2.now()).toBe(Date.parse('2026-10-14T00:03:00.000Z'));

    // clock1 dispose() 自动释放剩余绑定（clientA 与 clientB），不影响 clock2
    clock1.dispose();
    const clientA2 = axios.create({
      adapter: async (config) => createResponse(config, { Date: 'Wed, 14 Oct 2026 00:09:00 GMT' }),
    });
    const noopUnbind = clock1.syncByAxios(clientA2);
    noopUnbind();
    await clientA.get('/after-clock1-dispose');
    expect(clock1.now()).toBe(Date.parse('2026-10-14T00:07:00.000Z'));
    expect(clock2.now()).toBe(Date.parse('2026-10-14T00:03:00.000Z'));

    unbindA2();
    unbindB();
    unbindClock2();
    clock2.dispose();
  });

  it('外部 clear() 复用编号时不误删第三方回调，复绑时检测丢失并重装，旧句柄不释放新绑定', async () => {
    const client = axios.create({
      adapter: async (config) => createResponse(config, { Date: 'Wed, 14 Oct 2026 00:04:00 GMT' }),
    });
    const clock = createWebServerTime({ referenceClock: createFixedClock(baseMs) });

    const unbindOld = clock.syncByAxios(client);

    // 宿主外部清空并立即注册第三方拦截器，复用编号 0
    client.interceptors.response.clear();
    const thirdPartySpy = vi.fn((res: AxiosResponse) => res);
    const thirdPartyId = client.interceptors.response.use(thirdPartySpy);
    expect(thirdPartyId).toBe(0);

    // 情形 A：复绑时通过 forEach 核验发现原回调已不在，重新安装新拦截器
    const unbindNew = clock.syncByAxios(client);

    // 调用旧句柄：绝不能误删 thirdParty(0) 或新绑定(1)
    unbindOld();
    unbindOld();

    await client.get('/check-reinstall');
    expect(thirdPartySpy).toHaveBeenCalledTimes(1);
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:04:00.000Z'));

    // 释放新句柄：仅移除自身，第三方拦截器完好无损
    unbindNew();
    const res2 = await client.get('/after-new-unbind');
    expect(res2.status).toBe(200);
    expect(thirdPartySpy).toHaveBeenCalledTimes(2);

    // 情形 B：外部 clear() 复用编号 0 后不复绑直接释放旧句柄，同样不得误删第三方拦截器
    const unbindBeforeClear = clock.syncByAxios(client);
    client.interceptors.response.clear();
    const thirdPartySpy2 = vi.fn((res: AxiosResponse) => res);
    expect(client.interceptors.response.use(thirdPartySpy2)).toBe(0);
    unbindBeforeClear();

    await client.get('/after-clear-unbind');
    expect(thirdPartySpy2).toHaveBeenCalledTimes(1);

    clock.dispose();
  });

  it('响应晚到（在途期间解绑或外部 clear() 后才返回）不污染时钟或新绑定', async () => {
    const slowSlot: {
      resolve: ((res: AxiosResponse) => void) | undefined;
      config: InternalAxiosRequestConfig | undefined;
    } = {
      resolve: undefined,
      config: undefined,
    };

    const client = axios.create({
      adapter: (config) => {
        slowSlot.config = config;
        if (config.url === '/slow') {
          return new Promise<AxiosResponse>((resolve) => {
            slowSlot.resolve = resolve;
          });
        }
        return Promise.resolve(createResponse(config, { Date: 'Wed, 14 Oct 2026 00:05:00 GMT' }));
      },
    });

    const clock = createWebServerTime({ referenceClock: createFixedClock(baseMs) });
    const unbind1 = clock.syncByAxios(client);

    // 发出慢请求（Axios 在发请求时已将当前拦截器排入 Promise 链）
    const slowPromise = client.get('/slow');

    // 在途期间解绑并建立新绑定，用快请求校准到 00:05:00
    unbind1();
    const unbind2 = clock.syncByAxios(client);
    await client.get('/fast');
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:05:00.000Z'));

    // 慢请求携带较旧时间晚到：原响应正常返回，但旧回调已失效绝不覆盖新校准值
    expect(slowSlot.resolve).toBeDefined();
    expect(slowSlot.config).toBeDefined();
    if (slowSlot.resolve !== undefined && slowSlot.config !== undefined) {
      const slowResponse = createResponse(slowSlot.config, { Date: 'Wed, 14 Oct 2026 00:01:00 GMT' }, { tag: 'slow' });
      slowSlot.resolve(slowResponse);
      const settled = await slowPromise;
      expect(settled).toBe(slowResponse);
    }
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:05:00.000Z'));

    // 在途期间未解绑但被宿主外部 clear()，晚到回调通过 forEach 核验发现已被移除也不得校时
    const slowPromise2 = client.get('/slow');
    client.interceptors.response.clear();
    if (slowSlot.resolve !== undefined && slowSlot.config !== undefined) {
      const slowResponse2 = createResponse(slowSlot.config, { Date: 'Wed, 14 Oct 2026 00:09:00 GMT' });
      slowSlot.resolve(slowResponse2);
      const settled2 = await slowPromise2;
      expect(settled2).toBe(slowResponse2);
    }
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:05:00.000Z'));

    unbind2();
    clock.dispose();
  });

  it('拆包顺序、坏响应头与成功/失败对象引用保持不变', async () => {
    const rawSuccessData = { payload: 42 };
    let expectedResponseObj: AxiosResponse | undefined = undefined;
    const customFailure = new Error('network failed');

    const client = axios.create({
      adapter: async (config) => {
        if (config.url === '/fail') {
          throw customFailure;
        }
        if (config.url === '/bad-date') {
          expectedResponseObj = createResponse(config, { Date: 'not-a-date' }, rawSuccessData);
          return expectedResponseObj;
        }
        expectedResponseObj = createResponse(config, { Date: 'Wed, 14 Oct 2026 00:06:00 GMT' }, rawSuccessData);
        return expectedResponseObj;
      },
    });

    const clock = createWebServerTime({ referenceClock: createFixedClock(baseMs) });
    const unbind = clock.syncByAxios(client);

    // 1. 成功响应对象引用严格不变
    const okRes = await client.get('/ok');
    expect(okRes).toBe(expectedResponseObj);
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:06:00.000Z'));

    // 2. 坏 Date 响应不抛校时异常，响应对象引用不变，不污染原校准值
    const badRes = await client.get('/bad-date');
    expect(badRes).toBe(expectedResponseObj);
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:06:00.000Z'));

    // 3. 失败原因严格原样透传
    await expect(client.get('/fail')).rejects.toBe(customFailure);

    // 4. 在 syncByAxios 之后安装业务拆包拦截器：先校时、后拆包
    client.interceptors.response.use((res) => res);
    const unwrapClient = axios.create({
      adapter: async (config) => createResponse(config, { Date: 'Wed, 14 Oct 2026 00:08:00 GMT' }, rawSuccessData),
    });
    const unbindBeforeUnwrap = clock.syncByAxios(unwrapClient);
    let unwrappedPayload: unknown = undefined;
    unwrapClient.interceptors.response.use((res) => {
      unwrappedPayload = res.data;
      return res;
    });
    await unwrapClient.get('/before-unwrap');
    expect(unwrappedPayload).toBe(rawSuccessData);
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:08:00.000Z'));
    unbindBeforeUnwrap();

    // 5. 在 syncByAxios 之前已拆包为非响应对象（通过受控替身模拟已拆包传递）：安全忽略且原样透传
    const fulfilledSlot: { fn: (<R>(response: R) => R) | undefined } = { fn: undefined };
    const unwrappedMock: AxiosLike = {
      interceptors: {
        response: {
          use(fulfilled) {
            fulfilledSlot.fn = fulfilled;
            return 0;
          },
          eject() {},
        },
      },
    };
    const unbindAfterUnwrap = clock.syncByAxios(unwrappedMock);
    expect(fulfilledSlot.fn).toBeDefined();
    if (fulfilledSlot.fn !== undefined) {
      const bizObj = { code: 0, result: 'ok' };
      expect(fulfilledSlot.fn(bizObj)).toBe(bizObj);
      expect(fulfilledSlot.fn('plain-string')).toBe('plain-string');
      // response.headers getter 抛错时仍原样透传 response 不抛异常
      const throwingResponse = {};
      Object.defineProperty(throwingResponse, 'headers', {
        get() {
          throw new Error('headers getter boom');
        },
      });
      expect(fulfilledSlot.fn(throwingResponse)).toBe(throwingResponse);
    }
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:08:00.000Z'));

    unbindAfterUnwrap();
    unbind();
    clock.dispose();
  });

  it('无枚举宿主（仅 use/eject）保留接收者并按编号 0 正常移除；枚举抛错宿主核验失败不盲删', () => {
    const clock = createWebServerTime({ referenceClock: createFixedClock(baseMs) });

    // 1. 仅有 use/eject 且强校验 this receiver 的宿主
    class MinimalManager {
      readonly #handlers = new Map<number, <R>(response: R) => R>();
      readonly ejectedIds: number[] = [];
      #nextId = 0;

      use(fulfilled: <R>(response: R) => R): number {
        const id = this.#nextId;
        this.#nextId += 1;
        this.#handlers.set(id, fulfilled);
        return id;
      }

      eject(id: number): void {
        this.ejectedIds.push(id);
        this.#handlers.delete(id);
      }

      invoke(id: number, res: unknown): unknown {
        const fn = this.#handlers.get(id);
        return fn !== undefined ? fn(res) : res;
      }
    }

    const minimalManager = new MinimalManager();
    const minimalClient: AxiosLike = { interceptors: { response: minimalManager } };

    const u1 = clock.syncByAxios(minimalClient);
    const u2 = clock.syncByAxios(minimalClient);
    const sampleRes = { headers: { Date: 'Wed, 14 Oct 2026 00:11:00 GMT' } };
    expect(minimalManager.invoke(0, sampleRes)).toBe(sampleRes);
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:11:00.000Z'));

    u1();
    expect(minimalManager.ejectedIds).toEqual([]);
    u2();
    expect(minimalManager.ejectedIds).toEqual([0]);

    // 2. forEach 枚举抛错：复绑/回包不抛错，末退先失活且不盲目调用 eject
    const ejectedOnBroken: number[] = [];
    const brokenCbSlot: { fn: (<R>(response: R) => R) | undefined } = { fn: undefined };
    const brokenForEachManager = {
      use(fulfilled: <R>(response: R) => R): number {
        brokenCbSlot.fn = fulfilled;
        return 7;
      },
      eject(id: number): void {
        ejectedOnBroken.push(id);
      },
      forEach(_visitor: (handler: unknown) => void): void {
        throw new Error('forEach broken');
      },
    };
    const brokenClient: AxiosLike = { interceptors: { response: brokenForEachManager } };

    const b1 = clock.syncByAxios(brokenClient);
    const b2 = clock.syncByAxios(brokenClient);
    const resWhileActive = { headers: { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' } };
    expect(brokenCbSlot.fn?.(resWhileActive)).toBe(resWhileActive);
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:12:00.000Z'));

    b1();
    b2();
    // 核验抛错，严禁盲删
    expect(ejectedOnBroken).toEqual([]);
    // 已失活：后续再触发迟到回调不再校时
    const resAfterUnbind = { headers: { Date: 'Wed, 14 Oct 2026 00:15:00 GMT' } };
    expect(brokenCbSlot.fn?.(resAfterUnbind)).toBe(resAfterUnbind);
    expect(clock.now()).toBe(Date.parse('2026-10-14T00:12:00.000Z'));

    clock.dispose();
  });

  it('D7 读取 forEach 抛错时透传成功响应，末退不抛错、不盲删且迟到回调失效', () => {
    const { manager, client, latest } = createInterceptorHost();
    Object.defineProperty(manager, 'forEach', {
      get() {
        throw new Error('cannot enumerate');
      },
    });
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const release = clock.syncByAxios(client);
    const callback = latest();
    const response = { headers: { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' } };
    expect(callback(response)).toBe(response);
    expect(clock.now()).toBe(baseMs + 720_000);
    expect(release).not.toThrow();
    release();
    expect(manager.eject).not.toHaveBeenCalled();
    expect(callback(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D7 读取 forEach 抛错时复绑共享回调，末退后重装且旧回调不影响新绑定', () => {
    const { manager, client, callbacks, latest } = createInterceptorHost();
    Object.defineProperty(manager, 'forEach', {
      get() {
        throw new Error('cannot enumerate');
      },
    });
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const first = clock.syncByAxios(client);
    const old = latest();
    const second = clock.syncByAxios(client);
    expect(callbacks).toHaveLength(1);
    first();
    const response = { headers: { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' } };
    expect(old(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(1);
    second();
    const release = clock.syncByAxios(client);
    expect(callbacks).toHaveLength(2);
    expect(old(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(latest()(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(2);
    release();
    expect(manager.eject).not.toHaveBeenCalled();
  });

  it('D7 宿主 eject 抛错时仍先失效且幂等释放，不干扰重新绑定', () => {
    const { manager, client, latest } = createInterceptorHost();
    manager.eject.mockImplementationOnce(() => {
      throw new Error('eject failed');
    });
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const release = clock.syncByAxios(client);
    const old = latest();
    expect(release).not.toThrow();
    release();
    expect(manager.eject).toHaveBeenCalledTimes(1);
    expect(manager.eject).toHaveBeenCalledWith(0);
    const next = clock.syncByAxios(client);
    const response = { headers: { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' } };
    expect(old(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(latest()(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(1);
    next();
    expect(manager.eject).toHaveBeenLastCalledWith(1);
  });

  it('D7 末退核验期间宿主重置并复绑复用编号，旧释放函数不得移除新回调', () => {
    const { manager, client, callbacks, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const handles: Array<() => void> = [];
    Object.assign(manager, {
      use(fulfilled: <R>(response: R) => R) {
        callbacks.push(fulfilled);
        return 0;
      },
      forEach(visit: (handler: unknown) => void) {
        visit(latest());
        if (callbacks.length === 1) handles.push(clock.syncByAxios(client));
      },
    });
    const release = clock.syncByAxios(client);
    const old = latest();
    release();
    expect(handles).toHaveLength(1);
    expect(manager.eject).not.toHaveBeenCalled();
    const response = { headers: { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' } };
    expect(old(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(latest()(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(1);
    handles.forEach((handle) => handle());
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
  });

  it.each([
    {
      label: '读取 response.headers 时末退',
      rebind: false,
      response(release: () => void, date: string) {
        return {
          get headers() {
            release();
            return { Date: date };
          },
        };
      },
    },
    {
      label: '读取 Date 属性时末退并复绑',
      rebind: true,
      response(release: () => void, date: string) {
        return {
          headers: {
            get Date() {
              release();
              return date;
            },
          },
        };
      },
    },
    {
      label: '调用 headers.get 解析 Content-Length 时末退并复绑',
      rebind: true,
      response(release: () => void, date: string) {
        return {
          headers: {
            get(name: string) {
              if (name === 'date') return date;
              release();
              return '256';
            },
          },
        };
      },
    },
  ])('D8 $label，旧样本不得提交或重排节拍', ({ response, rebind }) => {
    const { manager, client, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: { wallNow: Date.now } });
    const notify = vi.fn();
    const stop = clock.subscribe(notify);
    expect(clock.syncByTimestamp(baseMs + 5000)).toBe(true);
    const snapshot = clock.getSnapshot();
    const persist = vi.fn();
    const stopPersist = internal.onLiveCalibrated(persist);
    const release = clock.syncByAxios(client);
    const old = latest();
    const handles: Array<() => void> = [];
    const date = 'Wed, 14 Oct 2026 00:12:00 GMT';
    const value = response(() => {
      release();
      if (rebind) handles.push(clock.syncByAxios(client));
    }, date);
    vi.advanceTimersByTime(250);
    expect(old(value)).toBe(value);
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    expect(clock.getSnapshot()).toBe(snapshot);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(internal.getOffset()).toBe(5000);
    expect(clock.now()).toBe(baseMs + 5250);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(persist).not.toHaveBeenCalled();
    vi.advanceTimersByTime(750);
    expect(clock.getSnapshot().time).toBe(baseMs + 6000);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(handles).toHaveLength(rebind ? 1 : 0);
    if (rebind) {
      release();
      const next = { headers: { Date: date } };
      expect(latest()(next)).toBe(next);
      expect(clock.now()).toBe(baseMs + 720_000);
      expect(persist).toHaveBeenCalledTimes(1);
      handles.forEach((handle) => handle());
      expect(manager.eject).toHaveBeenLastCalledWith(1);
    }
    stopPersist();
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('D8 读取响应头时只退两份句柄之一，另一份仍可采纳本次样本', () => {
    const { manager, client, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const first = clock.syncByAxios(client);
    const second = clock.syncByAxios(client);
    const value = {
      get headers() {
        first();
        return { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' };
      },
    };
    expect(latest()(value)).toBe(value);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(clock.now()).toBe(baseMs + 720_000);
    expect(manager.eject).not.toHaveBeenCalled();
    second();
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('D8 解析期间宿主清空拦截器并复用编号，提交前复核身份且不误删', () => {
    const { manager, client, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const release = clock.syncByAxios(client);
    const old = latest();
    let active = old;
    Object.assign(manager, {
      forEach(visit: (handler: unknown) => void) {
        visit({ fulfilled: active });
      },
    });
    const response = {
      get headers() {
        active = <R>(value: R) => value;
        return { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' };
      },
    };
    expect(old(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(0);
    release();
    expect(manager.eject).not.toHaveBeenCalled();
  });

  it('D8 提交前的 forEach 报告回调仍存在但同步末退，不能采纳旧样本', () => {
    const { manager, client, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const release = clock.syncByAxios(client);
    let headersRead = false;
    Object.assign(manager, {
      forEach(visit: (handler: unknown) => void) {
        visit(latest());
        if (headersRead) release();
      },
    });
    const response = {
      get headers() {
        headersRead = true;
        return { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' };
      },
    };
    expect(latest()(response)).toBe(response);
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(clock.getSnapshot()).toEqual({ time: baseMs, isRelativeAccurate: false });
  });

  it('非法客户端结构、非法注册编号抛 TypeError，注册抛错原样透出且回调保持失活不留活绑定', () => {
    const clock = createWebServerTime({ referenceClock: createFixedClock(baseMs) });
    const internal = getCoreClockInternal(clock);
    expect(internal).toBeDefined();

    // 通过类型守卫以运行时 unknown 参数测试非法输入（零类型断言）
    const isUnknownUnaryFn = (value: unknown): value is (input: unknown) => unknown => typeof value === 'function';
    const rawSyncFn: unknown = clock.syncByAxios;
    const callSyncWithUnknown = (input: unknown): unknown => {
      if (!isUnknownUnaryFn(rawSyncFn)) {
        throw new Error('syncByAxios must be a function');
      }
      return rawSyncFn(input);
    };

    expect(() => callSyncWithUnknown(null)).toThrow(TypeError);
    expect(() => callSyncWithUnknown(undefined)).toThrow(TypeError);
    expect(() => callSyncWithUnknown(123)).toThrow(TypeError);
    expect(() => callSyncWithUnknown({})).toThrow(TypeError);
    expect(() => callSyncWithUnknown({ interceptors: {} })).toThrow(TypeError);
    expect(() => callSyncWithUnknown({ interceptors: { response: { use: () => 0 } } })).toThrow(TypeError);
    expect(() => callSyncWithUnknown({ interceptors: { response: { eject: () => {} } } })).toThrow(TypeError);

    // 非法注册编号全部抛 TypeError，且偷存的回调保持失活
    const invalidIds: unknown[] = [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, '0', undefined, null];
    for (const badId of invalidIds) {
      const leakedSlot: { fn: (<R>(response: R) => R) | undefined } = { fn: undefined };
      const badClient = {
        interceptors: {
          response: {
            use(fulfilled: <R>(response: R) => R): unknown {
              leakedSlot.fn = fulfilled;
              return badId;
            },
            eject(): void {},
          },
        },
      };
      expect(() => callSyncWithUnknown(badClient)).toThrow(TypeError);
      const fakeRes = { headers: { Date: 'Wed, 14 Oct 2026 00:20:00 GMT' } };
      expect(leakedSlot.fn?.(fakeRes)).toBe(fakeRes);
      expect(clock.getSnapshot().isRelativeAccurate).toBe(false);
    }

    // 注册异常原样透出，且不留活绑定
    const registerError = new RangeError('interceptor stack full');
    const leakedErrorSlot: { fn: (<R>(response: R) => R) | undefined } = { fn: undefined };
    const throwingClient: AxiosLike = {
      interceptors: {
        response: {
          use(fulfilled) {
            leakedErrorSlot.fn = fulfilled;
            throw registerError;
          },
          eject() {},
        },
      },
    };
    expect(() => clock.syncByAxios(throwingClient)).toThrow(registerError);
    const fakeResAfterThrow = { headers: { Date: 'Wed, 14 Oct 2026 00:21:00 GMT' } };
    expect(leakedErrorSlot.fn?.(fakeResAfterThrow)).toBe(fakeResAfterThrow);
    expect(clock.getSnapshot().isRelativeAccurate).toBe(false);

    clock.dispose();
  });

  it.each(['外层先退', '内层先退', '内层在安装中即退'])('S16 真实 Axios 在 use 中复绑，%s', async (order) => {
    const failure = new Error('adapter rejected');
    let original: AxiosResponse | undefined;
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      if (config.url === '/fail') throw failure;
      original = createResponse(config, { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' });
      return original;
    });
    const client = axios.create({ adapter });
    const manager = client.interceptors.response;
    const use = manager.use.bind(manager);
    const eject = vi.spyOn(manager, 'eject');
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    let registrations = 0;
    let inner: () => void = () => {
      throw new Error('未取得内层句柄');
    };
    manager.use = (fulfilled) => {
      registrations += 1;
      const id = use(fulfilled);
      if (id === 0) {
        inner = clock.syncByAxios(client);
        if (order === '内层在安装中即退') inner();
      }
      return id;
    };

    const outer = clock.syncByAxios(client);
    expect(inner).not.toBe(outer);
    expect(registrations).toBe(1);
    expect(adapter).not.toHaveBeenCalled();
    const first = order === '外层先退' ? outer : inner;
    const last = order === '外层先退' ? inner : outer;
    first();
    first();
    expect(eject).not.toHaveBeenCalled();
    const response = await client.get('/ok');
    expect(response).toBe(original);
    await expect(client.get('/fail')).rejects.toBe(failure);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(clock.now()).toBe(baseMs + 720_000);
    last();
    last();
    expect(eject).toHaveBeenCalledExactlyOnceWith(0);
    await client.get('/late');
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(adapter).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['原样抛错', '非法编号', '时钟销毁'])('S16 安装中复绑后%s，旧句柄和泄漏回调均作废', (mode) => {
    const { manager, client, callbacks, latest } = createInterceptorHost();
    const { disposableClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const response = { headers: { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' } };
    const failure = new RangeError('registration failed');
    const nested: Array<() => void> = [];
    manager.use = (fulfilled) => {
      callbacks.push(fulfilled);
      if (callbacks.length === 1) {
        nested.push(clock.syncByAxios(client));
        expect(fulfilled(response)).toBe(response);
        expect(internal.getCalibrationSeq()).toBe(0);
        if (mode === '原样抛错') throw failure;
        if (mode === '非法编号') return -1;
        clock.dispose();
      }
      return 0;
    };

    if (mode === '时钟销毁') {
      nested.push(clock.syncByAxios(client));
      expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    } else {
      let thrown: unknown;
      try {
        clock.syncByAxios(client);
      } catch (error) {
        thrown = error;
      }
      if (mode === '非法编号') expect(thrown).toBeInstanceOf(TypeError);
      else expect(thrown).toBe(failure);
      expect(manager.eject).not.toHaveBeenCalled();
    }
    expect(callbacks).toHaveLength(1);
    expect(nested).toHaveLength(mode === '时钟销毁' ? 2 : 1);
    const old = latest();
    const retry = clock.syncByAxios(client);
    nested.forEach((release) => {
      release();
      release();
    });
    expect(old(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(0);
    if (mode === '时钟销毁') {
      expect(callbacks).toHaveLength(1);
    } else {
      expect(callbacks).toHaveLength(2);
      expect(manager.eject).not.toHaveBeenCalled();
      expect(latest()(response)).toBe(response);
      expect(internal.getCalibrationSeq()).toBe(1);
    }
    retry();
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['首轮枚举尾部', '读取 eject 时', '末轮枚举尾部', '另一时钟重绑时'])(
    'S17 真实 Axios 在%s复用编号 0，末退保留新回调',
    async (stage) => {
      const client = axios.create({
        adapter: async (config) => createResponse(config, { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' }),
      });
      const manager = client.interceptors.response;
      const originalEach: unknown = Reflect.get(manager, 'forEach');
      if (typeof originalEach !== 'function') throw new Error('真实 Axios 缺少枚举方法');
      const clock = createWebServerTime({ referenceClock: createFixedClock(baseMs) });
      const other = createWebServerTime({ referenceClock: createFixedClock(baseMs) });
      const release = clock.syncByAxios(client);
      const thirdParty = vi.fn((value: AxiosResponse) => value);
      const replacements: number[] = [];
      const handles: Array<() => void> = [];
      const use = manager.use.bind(manager);
      manager.use = (fulfilled) => {
        const id = use(fulfilled);
        replacements.push(id);
        return id;
      };
      function replace() {
        if (replacements.length !== 0) return;
        manager.clear();
        if (stage === '另一时钟重绑时') handles.push(other.syncByAxios(client));
        else manager.use(thirdParty);
      }
      let rounds = 0;
      Object.assign(manager, {
        forEach(visit: (handler: unknown) => void) {
          rounds += 1;
          Reflect.apply(originalEach, this, [visit]);
          if (rounds === 1 && (stage === '首轮枚举尾部' || stage === '另一时钟重绑时')) replace();
          if (rounds === 2 && stage === '末轮枚举尾部') replace();
        },
      });
      const eject = vi.spyOn(manager, 'eject');
      if (stage === '读取 eject 时') {
        Object.defineProperty(manager, 'eject', {
          get() {
            replace();
            return eject;
          },
        });
      }
      release();
      release();
      expect(replacements).toEqual([0]);
      if (stage === '末轮枚举尾部') expect(eject).toHaveBeenCalledExactlyOnceWith(0);
      else expect(eject).not.toHaveBeenCalled();
      await client.get('/after-release');
      expect(clock.getSnapshot().isRelativeAccurate).toBe(false);
      if (stage === '另一时钟重绑时') {
        expect(other.now()).toBe(baseMs + 720_000);
        handles.forEach((stop) => stop());
        expect(eject).toHaveBeenCalledExactlyOnceWith(0);
      } else {
        expect(thirdParty).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([
    '首轮命中后抛错',
    '首轮前丢失枚举能力',
    '末轮前丢失枚举能力',
    '读取 eject 抛错',
    '末轮命中前抛错',
    '末轮访客迟到',
  ])('S17 %s，失效后不凭旧编号移除', (mode) => {
    const { manager, client, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    let rounds = 0;
    const delayed: Array<() => void> = [];
    Object.assign(manager, {
      forEach(visit: (handler: unknown) => void) {
        rounds += 1;
        if (rounds === 2) {
          if (mode === '末轮命中前抛错') throw new Error('cannot enumerate');
          if (mode === '末轮访客迟到') {
            delayed.push(() => visit(latest()));
            return;
          }
        }
        visit({ fulfilled: latest() });
        if (mode === '首轮命中后抛错') throw new Error('incomplete enumeration');
        if (mode === '末轮前丢失枚举能力') Reflect.deleteProperty(manager, 'forEach');
      },
    });
    const release = clock.syncByAxios(client);
    const eject = manager.eject;
    if (mode === '首轮前丢失枚举能力') Reflect.deleteProperty(manager, 'forEach');
    if (mode === '读取 eject 抛错') {
      Object.defineProperty(manager, 'eject', {
        get() {
          throw new Error('cannot access eject');
        },
      });
    }
    expect(release).not.toThrow();
    release();
    expect(delayed).toHaveLength(mode === '末轮访客迟到' ? 1 : 0);
    delayed.forEach((visit) => visit());
    expect(eject).not.toHaveBeenCalled();
    const response = { headers: { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' } };
    expect(latest()(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(0);
  });

  it('S17 末轮重复命中且移除抛错，保留接收者且不重试，不再采纳旧样本', () => {
    const { manager, client, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const response = { headers: { Date: 'Wed, 14 Oct 2026 00:12:00 GMT' } };
    let rounds = 0;
    Object.assign(manager, {
      forEach(visit: (handler: unknown) => void) {
        rounds += 1;
        for (let n = 0; n < 2; n += 1) {
          try {
            visit(latest());
          } catch {
            // 宿主吞掉访客异常后继续通知。
          }
        }
      },
    });
    manager.eject.mockImplementation(() => {
      latest()(response);
      throw new Error('cannot eject');
    });
    const release = clock.syncByAxios(client);
    expect(release).not.toThrow();
    release();
    expect(rounds).toBe(2);
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    expect(manager.eject.mock.contexts[0]).toBe(manager);
    expect(internal.getCalibrationSeq()).toBe(0);
  });
});
