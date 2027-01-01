import axios, { AxiosHeaders } from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebClockBundle, createWebServerTime } from '../../../packages/use-server-time/src/axios/index.js';
import type { AxiosLike } from '../../../packages/use-server-time/src/axios/index.js';
import { getCoreClockInternal } from '../../../packages/use-server-time/src/core/index.js';
import type { ReferenceClock, ServerTimeSyncOptions } from '../../../packages/use-server-time/src/core/index.js';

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

  it.each([
    { name: '无配置', header: false, body: false, offset: 0, calls: 0 },
    { name: '只配毫秒头', header: true, body: false, offset: 123, calls: 0 },
    { name: '只配正文', header: false, body: true, offset: 456, calls: 1 },
    { name: '同时配置', header: true, body: true, offset: 123, calls: 0 },
  ])('B1 $name 在真实 Axios 和仅有响应拦截器的宿主上采用同一优先级', async (scenario) => {
    const transformed = { rows: [{ ms: baseMs + 456 }] };
    const pick = vi.fn((_data: unknown) => transformed.rows.at(0)?.ms);
    const options =
      scenario.header || scenario.body
        ? {
            timestampHeader: scenario.header ? 'X-Server-MS' : undefined,
            getTimestampFromBody: scenario.body ? pick : undefined,
          }
        : undefined;
    const headers = { 'x-server-ms': String(baseMs + 123), Date: new Date(baseMs).toUTCString() };
    const real = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const host = createInterceptorHost();
    const substitute = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const transform = vi.fn((_raw: unknown) => transformed);
    let suppliedResponse: AxiosResponse | undefined;
    const failure = new Error('adapter rejection');
    const adapter = vi.fn<AxiosAdapter>(async (config) => {
      if (config.url === '/failure') throw failure;
      suppliedResponse = createResponse(config, headers, 'raw response');
      return suppliedResponse;
    });
    const client = axios.create({ adapter, transformResponse: [transform] });
    const requestUse = vi.spyOn(client.interceptors.request, 'use');
    const responseUse = vi.spyOn(client.interceptors.response, 'use');
    const stopReal = real.publicClock.syncByAxios(client, options);
    const stopSubstitute = substitute.publicClock.syncByAxios(host.client, options);
    expect(requestUse).not.toHaveBeenCalled();
    expect(responseUse.mock.calls[0]).toHaveLength(1);
    expect(adapter).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    let beforeUnwrap: unknown;
    const unwrap = (response: AxiosResponse<unknown>) => {
      beforeUnwrap = response;
      return response.data;
    };
    // Axios 的声明将每个拦截器的输出写成 AxiosResponse，运行时允许业务拆包。
    Reflect.apply(client.interceptors.response.use, client.interceptors.response, [unwrap]);
    expect(await client.get<unknown>('/sample')).toBe(transformed);
    expect(beforeUnwrap).toBe(suppliedResponse);
    expect(transform).toHaveBeenCalledExactlyOnceWith('raw response', expect.anything(), 200);
    if (scenario.calls === 1) {
      expect(pick.mock.calls[0]).toEqual([transformed]);
      expect(pick.mock.calls[0]?.[0]).toBe(transformed);
    }
    await expect(client.get('/failure')).rejects.toBe(failure);
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(pick).toHaveBeenCalledTimes(scenario.calls);
    expect(real.publicClock.now()).toBe(baseMs + scenario.offset);
    expect(real.internal.getCalibrationSeq()).toBe(1);

    const readBody = vi.fn(() => transformed);
    const response = {
      headers,
      get data() {
        return readBody();
      },
    };
    expect(host.latest()(response)).toBe(response);
    expect(readBody).toHaveBeenCalledTimes(scenario.calls);
    expect(pick).toHaveBeenCalledTimes(2 * scenario.calls);
    if (scenario.calls === 1) expect(pick.mock.calls[1]?.[0]).toBe(transformed);
    expect(substitute.publicClock.now()).toBe(baseMs + scenario.offset);
    expect(substitute.internal.getCalibrationSeq()).toBe(1);
    stopReal();
    stopSubstitute();
    expect(host.manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('缺头时选择器只读一次原始顶层数组，已知 Age 和头读取异常均不读正文', () => {
    const { client, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const body = [baseMs + 7];
    const pick = vi.fn((_data: unknown) => body[0]);
    const stop = clock.syncByAxios(client, { getTimestampFromBody: pick });
    const readBody = vi.fn(() => body);
    const cached = {
      headers: { aGe: '0' },
      get data() {
        return readBody();
      },
    };
    const unreadable = {
      get headers(): never {
        throw new Error('cannot read headers');
      },
      get data() {
        return readBody();
      },
    };
    expect(latest()(cached)).toBe(cached);
    expect(latest()(unreadable)).toBe(unreadable);
    expect(readBody).not.toHaveBeenCalled();
    expect(pick).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(0);
    const withoutHeaders = {
      get data() {
        return readBody();
      },
    };
    expect(latest()(withoutHeaders)).toBe(withoutHeaders);
    expect(readBody).toHaveBeenCalledTimes(1);
    expect(pick.mock.calls).toEqual([[body]]);
    expect(pick.mock.calls[0]?.[0]).toBe(body);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(clock.now()).toBe(baseMs + 7);
    stop();
  });

  it('无参数、undefined 和空配置共享同一响应管理器并各自释放', () => {
    const { client, manager, callbacks, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const first = clock.syncByAxios(client);
    const second = clock.syncByAxios({ interceptors: { response: manager } }, undefined);
    const third = clock.syncByAxios(client, {});
    expect(callbacks).toHaveLength(1);
    first();
    first();
    second();
    expect(manager.eject).not.toHaveBeenCalled();
    const response = { headers: { Date: new Date(baseMs).toUTCString() } };
    expect(latest()(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(1);
    third();
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('已安装配置按规范头名和函数引用共享，拒绝冲突且保留快照和计数', () => {
    const { client, manager, callbacks, latest } = createInterceptorHost();
    const { publicClock: clock } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const pick = vi.fn((_data: unknown) => baseMs + 100);
    const options = { timestampHeader: 'X-Server-Ms', getTimestampFromBody: pick };
    const first = clock.syncByAxios(client, options);
    options.timestampHeader = 'X-Changed';
    options.getTimestampFromBody = vi.fn((_data: unknown) => baseMs + 200);
    const second = clock.syncByAxios(client, { timestampHeader: 'x-server-mS', getTimestampFromBody: pick });
    expect(() => clock.syncByAxios(client)).toThrow(TypeError);
    expect(() => clock.syncByAxios(client, options)).toThrow(TypeError);
    expect(() => clock.syncByAxios(client, { timestampHeader: 'x-changed', getTimestampFromBody: pick })).toThrow(
      TypeError,
    );
    expect(() =>
      clock.syncByAxios(client, { timestampHeader: 'x-server-ms', getTimestampFromBody: () => baseMs + 100 }),
    ).toThrow(TypeError);
    expect(callbacks).toHaveLength(1);
    first();
    expect(manager.eject).not.toHaveBeenCalled();
    const response = { headers: { 'x-server-ms': baseMs + 3, 'x-changed': baseMs + 99 } };
    expect(latest()(response)).toBe(response);
    expect(clock.now()).toBe(baseMs + 3);
    expect(pick).not.toHaveBeenCalled();
    expect(options.getTimestampFromBody).not.toHaveBeenCalled();
    second();
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    const third = clock.syncByAxios(client, options);
    expect(callbacks).toHaveLength(2);
    third();
    expect(manager.eject).toHaveBeenLastCalledWith(1);
  });

  it('非法配置在接触 Axios 宿主之前抛 TypeError', () => {
    const { client, callbacks } = createInterceptorHost();
    const { publicClock: clock } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const readInterceptors = vi.fn(() => client.interceptors);
    const guardedClient = {
      get interceptors() {
        return readInterceptors();
      },
    };
    const unreadable: ServerTimeSyncOptions = {
      get timestampHeader(): never {
        throw new Error('cannot read options');
      },
    };
    expect(() => clock.syncByAxios(guardedClient, { timestampHeader: 'Date' })).toThrow(TypeError);
    expect(() => clock.syncByAxios(guardedClient, unreadable)).toThrow(TypeError);
    expect(readInterceptors).not.toHaveBeenCalled();
    expect(callbacks).toHaveLength(0);
  });

  it('安装中同配置复绑并独立计数，冲突不注册，未激活派发不占同对象名额', () => {
    const { client, manager, callbacks, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const readHeaders = vi.fn(() => ({ 'X-Server-Ms': baseMs + 5 }));
    const response = {
      get headers() {
        return readHeaders();
      },
    };
    const handles: Array<() => void> = [];
    manager.use = (fulfilled) => {
      callbacks.push(fulfilled);
      if (callbacks.length === 1) {
        handles.push(clock.syncByAxios(client, { timestampHeader: 'x-server-ms' }));
        expect(() => clock.syncByAxios(client, { timestampHeader: 'other-header' })).toThrow(TypeError);
        expect(() => clock.syncByAxios(client)).toThrow(TypeError);
        expect(fulfilled(response)).toBe(response);
        expect(readHeaders).not.toHaveBeenCalled();
      }
      return 0;
    };
    const first = clock.syncByAxios(client, { timestampHeader: 'X-Server-Ms' });
    expect(callbacks).toHaveLength(1);
    expect(handles).toHaveLength(1);
    expect(internal.getCalibrationSeq()).toBe(0);
    first();
    expect(manager.eject).not.toHaveBeenCalled();
    expect(latest()(response)).toBe(response);
    expect(readHeaders).toHaveBeenCalledTimes(1);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(clock.now()).toBe(baseMs + 5);
    handles.forEach((stop) => stop());
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('复绑枚举中宿主换代后，外层配置只与新登记比较', () => {
    const { client, manager, callbacks, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const firstOptions = { timestampHeader: 'X-First' };
    const nextOptions = { timestampHeader: 'X-Next' };
    const first = clock.syncByAxios(client, firstOptions);
    const old = latest();
    const nested: Array<() => void> = [];
    let shouldReplace = true;
    Object.assign(manager, {
      forEach(visit: (handler: unknown) => void) {
        if (shouldReplace) {
          shouldReplace = false;
          first();
          nested.push(clock.syncByAxios(client, nextOptions));
          visit(old);
          return;
        }
        visit(latest());
      },
    });
    expect(() => clock.syncByAxios(client, firstOptions)).toThrow(TypeError);
    expect(callbacks).toHaveLength(2);
    expect(nested).toHaveLength(1);
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    const response = { headers: { 'X-First': baseMs + 11, 'X-Next': baseMs + 22 } };
    expect(old(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(latest()(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(clock.now()).toBe(baseMs + 22);
    nested.forEach((release) => release());
    expect(manager.eject.mock.calls).toEqual([[0], [1]]);
  });

  it.each(['宿主枚举', '读取响应头', '选择器'])('B3 同一响应从%s递归派发，跨代仍可采纳', (stage) => {
    const { client, manager, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const reenter = vi.fn(() => {
      expect(latest()(response)).toBe(response);
    });
    function reenterAt(currentStage: string) {
      if (stage === currentStage && reenter.mock.calls.length === 0) reenter();
    }
    const readHeaders = vi.fn(() => {
      reenterAt('读取响应头');
      return { Date: new Date(baseMs + 1000).toUTCString() };
    });
    const body = { time: baseMs + 900 };
    const response = {
      get headers() {
        return readHeaders();
      },
      data: body,
    };
    const pick = vi.fn((_data: unknown) => {
      reenterAt('选择器');
      return undefined;
    });
    Object.assign(manager, {
      forEach(visit: (handler: unknown) => void) {
        reenterAt('宿主枚举');
        visit(latest());
      },
    });
    const options = { getTimestampFromBody: pick };
    const first = clock.syncByAxios(client, options);
    const old = latest();
    expect(old(response)).toBe(response);
    expect(old(response)).toBe(response);
    expect(reenter).toHaveBeenCalledTimes(1);
    expect(readHeaders).toHaveBeenCalledTimes(1);
    expect(pick).toHaveBeenCalledExactlyOnceWith(body);
    expect(internal.getCalibrationSeq()).toBe(1);
    first();
    const second = clock.syncByAxios(client, options);
    expect(old(response)).toBe(response);
    expect(readHeaders).toHaveBeenCalledTimes(1);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(latest()(response)).toBe(response);
    expect(readHeaders).toHaveBeenCalledTimes(2);
    expect(pick).toHaveBeenCalledTimes(2);
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(clock.now()).toBe(baseMs + 1000);
    second();
    expect(manager.eject.mock.calls).toEqual([[0], [1]]);
  });

  it('B3 部分解绑保留同代去重，保留已用句柄时新代仍可处理同一响应', () => {
    const { client, manager, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const readHeaders = vi.fn(() => ({ Date: new Date(baseMs + 1000).toUTCString() }));
    const response = {
      get headers() {
        return readHeaders();
      },
    };
    const first = clock.syncByAxios(client);
    const last = clock.syncByAxios(client);
    const old = latest();
    expect(old(response)).toBe(response);
    expect(internal.getCalibrationSeq()).toBe(1);

    first();
    first();
    expect(old(response)).toBe(response);
    expect(readHeaders).toHaveBeenCalledTimes(1);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(manager.eject).not.toHaveBeenCalled();

    last();
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    const releaseNew = clock.syncByAxios(client);
    last();
    expect(old(response)).toBe(response);
    expect(readHeaders).toHaveBeenCalledTimes(1);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(latest()(response)).toBe(response);
    expect(readHeaders).toHaveBeenCalledTimes(2);
    expect(internal.getCalibrationSeq()).toBe(2);
    releaseNew();
    expect(manager.eject.mock.calls).toEqual([[0], [1]]);
  });

  it('B3 毫秒候选被保护拒绝后同代响应不能重放，期满新响应可以校时', () => {
    const { client, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: { wallNow: Date.now } });
    const readDate = vi.fn(() => new Date(baseMs + 8000).toUTCString());
    const pick = vi.fn((_data: unknown) => baseMs + 10);
    const obsolete = {
      headers: {
        get Date() {
          return readDate();
        },
      },
      data: { value: baseMs + 10 },
    };
    const release = clock.syncByAxios(client, { getTimestampFromBody: pick });
    expect(clock.syncByTimestamp(baseMs)).toBe(true);
    const snapshot = clock.getSnapshot();
    vi.setSystemTime(baseMs + 8020);
    expect(latest()(obsolete)).toBe(obsolete);
    expect(pick).toHaveBeenCalledExactlyOnceWith(obsolete.data);
    expect(readDate).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(clock.now()).toBe(baseMs + 8020);
    expect(clock.getSnapshot()).toBe(snapshot);
    vi.setSystemTime(baseMs + 30_000);
    expect(latest()(obsolete)).toBe(obsolete);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(internal.getCalibrationSeq()).toBe(1);
    const fresh = { ...obsolete, data: { value: baseMs + 10 } };
    expect(latest()(fresh)).toBe(fresh);
    expect(pick).toHaveBeenCalledTimes(2);
    expect(readDate).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(clock.now()).toBe(baseMs + 10);
    expect(vi.getTimerCount()).toBe(0);
    release();
  });

  it('选择器中末退并换配置重绑，同对象可由新回调采纳且旧候选不得提交', () => {
    const { client, manager, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: createFixedClock(baseMs) });
    const response = { headers: { 'X-New-Ms': baseMs + 222 }, data: { ms: baseMs + 111 } };
    const releases: Array<() => void> = [];
    const pick = vi.fn((_data: unknown) => {
      first();
      releases.push(clock.syncByAxios(client, { timestampHeader: 'x-new-ms' }));
      expect(latest()(response)).toBe(response);
      return baseMs + 111;
    });
    const first = clock.syncByAxios(client, { getTimestampFromBody: pick });
    const old = latest();
    expect(old(response)).toBe(response);
    expect(pick).toHaveBeenCalledExactlyOnceWith(response.data);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(clock.now()).toBe(baseMs + 222);
    expect(manager.eject).toHaveBeenCalledExactlyOnceWith(0);
    expect(old(response)).toBe(response);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(releases).toHaveLength(1);
    releases.forEach((release) => release());
    expect(manager.eject.mock.calls).toEqual([[0], [1]]);
  });

  it.each([999, 1000])('A10 Axios 在宿主枚举前取观察点，本地滞留 %i 毫秒', (delay) => {
    let elapsed = 0;
    const { client, manager, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({
      referenceClock: {
        wallNow: () => baseMs + elapsed,
        readMonotonic: () => ({ origin: baseMs, now: elapsed }),
      },
    });
    Object.assign(manager, {
      forEach(visit: (handler: unknown) => void) {
        elapsed = delay;
        visit(latest());
      },
    });
    const release = clock.syncByAxios(client, { timestampHeader: 'X-Server-Ms' });
    const response = {
      headers: { 'X-Server-Ms': baseMs + 20 },
      config: { url: 'https://api.example.test/sync', requestStart: baseMs - 8000 },
    };
    expect(latest()(response)).toBe(response);
    const accepted = delay === 999;
    expect(internal.getCalibrationSeq()).toBe(accepted ? 1 : 0);
    expect(clock.now()).toBe(baseMs + delay + (accepted ? 20 : 0));
    release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    {
      name: '最终地址优先且规范化默认端口',
      first: {
        request: { responseURL: 'https://API.example.test:443/a' },
        config: { url: 'https://initial.example.test/a' },
      },
      second: { request: { res: { responseUrl: 'https://api.example.test/b' } } },
      estimate: 1010.5,
    },
    {
      name: '同一初始地址跳到不同最终端口',
      first: {
        request: { responseURL: 'https://api.example.test/a' },
        config: { url: 'https://initial.example.test/a' },
      },
      second: {
        request: { responseURL: 'https://api.example.test:8443/a' },
        config: { url: 'https://initial.example.test/a' },
      },
      estimate: 1000,
    },
    {
      name: '相对路径由绝对基址确定来源',
      first: { config: { baseURL: 'https://api.example.test/base', url: '/a' } },
      second: { config: { url: 'https://api.example.test/b' } },
      estimate: 1010.5,
    },
    {
      name: '缺省允许跨源绝对地址覆盖基址',
      first: { config: { baseURL: 'https://other.example.test/base', url: 'https://api.example.test/a' } },
      second: { config: { url: 'https://api.example.test/b' } },
      estimate: 1010.5,
    },
    {
      name: '禁止绝对地址覆盖时由基址确定来源',
      first: {
        config: {
          baseURL: 'https://api.example.test/base',
          url: 'https://other.example.test/a',
          allowAbsoluteUrls: false,
        },
      },
      second: { config: { url: 'https://api.example.test/b' } },
      estimate: 1010.5,
    },
    {
      name: '无法确定来源的相对路径',
      first: { config: { url: '/a' } },
      second: { config: { url: '/b' } },
      estimate: 1000,
    },
    {
      name: '缺省允许的协议相对地址无确定来源',
      first: { config: { baseURL: 'https://api.example.test/base', url: '//api.example.test/a' } },
      second: { config: { url: 'https://api.example.test/b' } },
      estimate: 1000,
    },
    {
      name: '最终地址含凭据而配置来源相同',
      first: {
        request: { responseURL: 'https://user:pass@api.example.test/a' },
        config: { url: 'https://api.example.test/a' },
      },
      second: { config: { url: 'https://api.example.test/b' } },
      estimate: 1000,
    },
    {
      name: '最终地址证据相互冲突',
      first: {
        request: { responseURL: 'https://api.example.test/a', res: { responseUrl: 'https://other.example.test/a' } },
        config: { url: 'https://api.example.test/a' },
      },
      second: { config: { url: 'https://api.example.test/b' } },
      estimate: 1000,
    },
  ])('A3/A14 $name 的日期采样结果', ({ first, second, estimate }) => {
    const { client, latest } = createInterceptorHost();
    const { publicClock: clock, internal } = createWebClockBundle({ referenceClock: { wallNow: Date.now } });
    const release = clock.syncByAxios(client);
    vi.setSystemTime(baseMs + 899);
    const initial = { ...first, headers: { Date: new Date(baseMs).toUTCString() } };
    expect(latest()(initial)).toBe(initial);
    expect(clock.getSnapshot()).toEqual({ time: baseMs, isRelativeAccurate: true });
    vi.setSystemTime(baseMs + 920);
    const next = { ...second, headers: { Date: new Date(baseMs + 1000).toUTCString() } };
    expect(latest()(next)).toBe(next);
    expect(internal.getOffset()).toBe(estimate - 920);
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(clock.getSnapshot()).toEqual({ time: baseMs + estimate, isRelativeAccurate: true });
    expect(clock.now()).toBe(baseMs + estimate);
    expect(vi.getTimerCount()).toBe(0);
    release();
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
              if (name === 'content-length') {
                release();
                return '256';
              }
              return undefined;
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
    if (!rebind) handles.push(clock.syncByAxios(client));
    release();
    const protectedSnapshot = clock.getSnapshot();
    const protectedResponse = { headers: { Date: date } };
    expect(latest()(protectedResponse)).toBe(protectedResponse);
    expect(clock.getSnapshot()).toBe(protectedSnapshot);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(persist).not.toHaveBeenCalled();

    vi.setSystemTime(baseMs + 30_000);
    const expired = { headers: { Date: date } };
    expect(old(expired)).toBe(expired);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(latest()(expired)).toBe(expired);
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(clock.now()).toBe(baseMs + 720_000);
    expect(persist).toHaveBeenCalledTimes(1);
    handles.forEach((handle) => handle());
    expect(manager.eject).toHaveBeenLastCalledWith(1);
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
