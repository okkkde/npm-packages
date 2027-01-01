import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerTimeSyncOptions } from '../../../packages/use-server-time/src/miniprogram/index.js';
import { createMockRequestTask, installMiniProgramEnv } from './mock-miniprogram.js';

const BASE_MS = Date.UTC(2026, 0, 1);
const DATE = 'Thu, 01 Jan 2026 00:00:00 GMT';

type Callback = 'success' | 'fail' | 'complete';

async function loadClock() {
  vi.resetModules();
  const { serverTime } = await import('../../../packages/use-server-time/src/miniprogram/index.js');
  const { getCoreClockInternal } = await import('../../../packages/use-server-time/src/core/index.js');
  const internal = getCoreClockInternal(serverTime);
  if (internal === undefined) {
    throw new Error('Missing WeChat clock internals');
  }
  return { serverTime, internal };
}

function invokeRequest(wx: object, options: unknown, receiver: unknown = wx, ...extra: unknown[]): unknown {
  const request: unknown = Reflect.get(wx, 'request');
  if (typeof request !== 'function') {
    throw new TypeError('Missing wx.request');
  }
  return Reflect.apply(request, receiver, [options, ...extra]);
}

function invokeCallback(options: unknown, name: Callback, receiver: unknown, ...args: unknown[]): unknown {
  if (typeof options !== 'object' || options === null) {
    return undefined;
  }
  const callback: unknown = Reflect.get(options, name);
  return typeof callback === 'function' ? Reflect.apply(callback, receiver, args) : undefined;
}

function makeManualHost(configure?: (options: unknown) => void) {
  const calls: { options: unknown; task: ReturnType<typeof createMockRequestTask> }[] = [];
  const request = vi.fn(function (this: unknown, options: unknown, ..._extra: unknown[]) {
    const task = createMockRequestTask(calls.length + 1, { url: 'native-task' });
    Object.defineProperty(task, 'abort', {
      value: vi.fn(() => {
        const error = { errMsg: 'request:fail abort' };
        invokeCallback(options, 'fail', options, error);
        invokeCallback(options, 'complete', options, error);
      }),
    });
    calls.push({ options, task });
    configure?.(options);
    return task;
  });
  const host = { request };
  vi.stubGlobal('wx', host);
  return {
    host,
    request,
    getCall(index: number) {
      const call = calls[index];
      if (call === undefined) {
        throw new Error('Missing request');
      }
      return call;
    },
  };
}

describe('微信请求校时配置和重入', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_MS);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('双配仅用最终毫秒头，丢弃冲突的早头且零读正文，业务仍可清空头监听', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const pick = vi.fn(() => BASE_MS + 456);
    const readBody = vi.fn(() => ({ ms: BASE_MS + 456 }));
    const release = serverTime.syncByWxRequest({ timestampHeader: 'X-Server-MS', getTimestampFromBody: pick });
    expect(release).toBeTypeOf('function');
    const business = vi.fn();
    const returned = invokeRequest(fixture.host, { url: 'https://api.example.com/time', success: business });
    const { options, task } = fixture.getCall(0);
    expect(returned).toBe(task);
    expect(task.getHeaderListenerCount()).toBe(0);
    const businessHeader = vi.fn();
    task.onHeadersReceived(businessHeader);
    task.emitHeaders({ 'X-Server-MS': String(BASE_MS + 123) });
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(false);
    task.offHeadersReceived();
    const final = Object.defineProperty({ header: { 'x-server-ms': String(BASE_MS + 789) } }, 'data', {
      get: readBody,
    });
    invokeCallback(options, 'success', options, final);
    expect(serverTime.getSnapshot()).toEqual({ time: BASE_MS + 789, isRelativeAccurate: true });
    expect(businessHeader).toHaveBeenCalledTimes(1);
    expect(business).toHaveBeenCalledTimes(1);
    expect(business.mock.calls[0]).toHaveLength(1);
    expect(business.mock.calls[0]?.[0]).toBe(final);
    expect(readBody).not.toHaveBeenCalled();
    expect(pick).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(fixture.request).toHaveBeenCalledTimes(1);
    task.abort();
    expect(internal.getCalibrationSeq()).toBe(1);
    release?.();
  });

  it('缺最终头时为缺省 success 注入观察者，并把原始顶层数组作为唯一选择参数', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const rawData = [{ millis: BASE_MS + 456 }];
    const pick = vi.fn((data: unknown) => (data === rawData ? BASE_MS + 456 : undefined));
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: pick });
    const original = { url: 'https://api.example.com/time' };
    const returned = invokeRequest(fixture.host, original);
    const { options, task } = fixture.getCall(0);
    expect(returned).toBe(task);
    expect(Object.getOwnPropertyDescriptor(original, 'success')).toBeUndefined();
    expect(invokeCallback(options, 'success', options, { data: rawData })).toBeUndefined();
    expect(pick).toHaveBeenCalledExactlyOnceWith(rawData);
    expect(pick.mock.calls[0]?.[0]).toBe(rawData);
    expect(serverTime.now()).toBe(BASE_MS + 456);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(fixture.request).toHaveBeenCalledTimes(1);
    release?.();
  });

  it('最终头缺失且选择器无值时不回捞早头，重复成功回调只转交业务', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const pick = vi.fn(() => undefined);
    const business = vi.fn();
    const release = serverTime.syncByWxRequest({ timestampHeader: 'X-Server-MS', getTimestampFromBody: pick });
    invokeRequest(fixture.host, { url: 'https://api.example.com/time', success: business });
    const { options, task } = fixture.getCall(0);
    const original = serverTime.getSnapshot();
    task.emitHeaders({ 'X-Server-MS': String(BASE_MS + 123), Date: DATE });
    const first = { data: { millis: 'invalid' } };
    const second = { header: { 'X-Server-MS': BASE_MS + 789 } };
    invokeCallback(options, 'success', options, first);
    invokeCallback(options, 'success', options, second);
    expect(serverTime.getSnapshot()).toBe(original);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(pick).toHaveBeenCalledExactlyOnceWith(first.data);
    expect(business.mock.calls).toEqual([[first], [second]]);
    expect(fixture.request).toHaveBeenCalledTimes(1);
    release?.();
  });

  it('正文成功晚于 1000ms 时以最终时刻拒绝，即使早头及时到达', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const pick = vi.fn(() => undefined);
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: pick });
    invokeRequest(fixture.host, { url: 'https://api.example.com/time' });
    const { options, task } = fixture.getCall(0);
    vi.advanceTimersByTime(40);
    task.emitHeaders({ Date: DATE });
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(false);
    vi.advanceTimersByTime(4000);
    invokeCallback(options, 'success', options, { header: { Date: DATE }, data: null });
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(false);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(fixture.request).toHaveBeenCalledTimes(1);
    release?.();
  });

  it('无正文时使用及时的早头，后续 404 成功与取消不改既有校时', async () => {
    const env = installMiniProgramEnv();
    try {
      const { serverTime, internal } = await loadClock();
      const release = serverTime.syncByWxRequest();
      const business = vi.fn();
      const returned = invokeRequest(env.wx, { url: 'https://api.example.com/time', success: business });
      const task = env.requestTasks[0];
      if (task === undefined) {
        throw new Error('Missing request');
      }
      expect(returned).toBe(task);
      const originalAbort = task.abort;
      vi.advanceTimersByTime(40);
      task.emitHeaders({ Date: DATE });
      expect(serverTime.now()).toBe(BASE_MS);
      vi.advanceTimersByTime(4000);
      task.succeed(404, { Date: 'Thu, 01 Jan 2026 00:00:08 GMT' });
      expect(business).toHaveBeenCalledTimes(1);
      expect(task.abort).toBe(originalAbort);
      task.abort();
      expect(serverTime.now()).toBe(BASE_MS + 4000);
      expect(internal.getCalibrationSeq()).toBe(1);
      expect(env.requestCallCount()).toBe(1);
      release?.();
    } finally {
      env.restore();
    }
  });

  it('耗时 8020ms 的正文毫秒样本不采，原业务仍接收该响应', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const pick = vi.fn(() => BASE_MS + 10);
    const success = vi.fn();
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: pick });
    invokeRequest(fixture.host, { url: 'https://api.example.com/time', success });
    const { options } = fixture.getCall(0);
    vi.advanceTimersByTime(8020);
    const response = { data: BASE_MS + 10 };
    invokeCallback(options, 'success', options, response);
    expect(success).toHaveBeenCalledExactlyOnceWith(response);
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(false);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(fixture.request).toHaveBeenCalledTimes(1);
    release?.();
  });

  it('毫秒头模式拒绝年龄并封口，普通坏头可重等但已选超时头不重试', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const release = serverTime.syncByWxRequest({ timestampHeader: 'X-Server-MS' });
    const originalOptions = { url: 'https://api.example.com/time' };
    invokeRequest(fixture.host, originalOptions);
    const first = fixture.getCall(0);
    expect(first.options).toBe(originalOptions);
    first.task.emitHeaders({ Age: '0', 'X-Server-MS': String(BASE_MS + 123) });
    first.task.emitHeaders({ 'X-Server-MS': String(BASE_MS + 123) });
    expect(first.task.getHeaderListenerCount()).toBe(0);
    expect(internal.getCalibrationSeq()).toBe(0);

    invokeRequest(fixture.host, originalOptions);
    const second = fixture.getCall(1).task;
    second.emitHeaders({ 'X-Server-MS': 'invalid' });
    expect(second.getHeaderListenerCount()).toBe(1);
    vi.advanceTimersByTime(1000);
    second.emitHeaders({ 'X-Server-MS': String(BASE_MS + 456) });
    expect(second.getHeaderListenerCount()).toBe(0);
    expect(internal.getCalibrationSeq()).toBe(0);

    invokeRequest(fixture.host, originalOptions);
    const third = fixture.getCall(2).task;
    third.emitHeaders({ 'X-Server-MS': String(BASE_MS + 789) });
    expect(serverTime.now()).toBe(BASE_MS + 789);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(fixture.request).toHaveBeenCalledTimes(3);
    release?.();
  });

  it('同步成功时保留自定义原型、符号、描述符、额外参数、业务接收者、返回和先校时顺序', async () => {
    const receiver = {};
    const completeReceiver = {};
    const response = { data: { ms: BASE_MS + 456 } };
    const extra = {};
    const callbackReturn = {};
    const completeReturn = {};
    const events: string[] = [];
    const { serverTime, internal } = await loadClock();
    let originalOptions: object | undefined;
    const success = vi.fn(function (this: unknown, res: unknown, tail: unknown) {
      events.push('success');
      expect(this).toBe(originalOptions);
      expect(res).toBe(response);
      expect(tail).toBe(extra);
      expect(serverTime.now()).toBe(BASE_MS + 456);
      return callbackReturn;
    });
    const complete = vi.fn(function (this: unknown) {
      events.push('complete');
      expect(this).toBe(completeReceiver);
      return completeReturn;
    });
    const prototype = { complete };
    const symbol = Symbol('request-channel');
    const unused = vi.fn(() => 'unused');
    const original = { url: 'https://api.example.com/time', [symbol]: extra };
    Object.setPrototypeOf(original, prototype);
    Object.defineProperty(original, 'unrelated', { get: unused });
    Object.defineProperty(original, 'success', {
      value: success,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    originalOptions = original;
    const fixture = makeManualHost((options) => {
      expect(options).not.toBe(original);
      if (typeof options !== 'object' || options === null) {
        throw new Error('Expected copied options');
      }
      expect(Object.getPrototypeOf(options)).toBe(prototype);
      expect(Object.getOwnPropertyDescriptor(options, symbol)).toEqual(
        Object.getOwnPropertyDescriptor(original, symbol),
      );
      expect(Object.getOwnPropertyDescriptor(options, 'unrelated')?.get).toBe(unused);
      expect(Object.getOwnPropertyDescriptor(options, 'success')).toMatchObject({
        configurable: false,
        enumerable: false,
        writable: false,
      });
      expect(invokeCallback(options, 'success', options, response, extra)).toBe(callbackReturn);
      expect(invokeCallback(options, 'complete', completeReceiver, response)).toBe(completeReturn);
      events.push('return');
    });
    const select = vi.fn(() => {
      events.push('clock');
      return BASE_MS + 456;
    });
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: select });
    const returned = invokeRequest(fixture.host, original, receiver, extra);
    expect(returned).toBe(fixture.getCall(0).task);
    expect(fixture.request.mock.contexts).toEqual([receiver]);
    expect(fixture.request.mock.calls[0]?.[1]).toBe(extra);
    expect(fixture.request).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledExactlyOnceWith(response.data);
    expect(Object.getOwnPropertyDescriptor(original, 'success')?.value).toBe(success);
    expect(unused).not.toHaveBeenCalled();
    expect(events).toEqual(['clock', 'success', 'complete', 'return']);
    expect(internal.getCalibrationSeq()).toBe(1);
    release?.();
  });

  it('回调访问器与描述符检查抛错各自原样旁路，后续普通请求仍成功', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const selector = vi.fn(() => BASE_MS + 456);
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: selector });
    const getter = vi.fn(() => vi.fn());
    const accessor = Object.defineProperty({ url: 'https://api.example.com/time' }, 'success', { get: getter });
    const uncopyable = new Proxy(
      { url: 'https://api.example.com/time' },
      {
        ownKeys() {
          throw new Error('copy unavailable');
        },
      },
    );
    expect(invokeRequest(fixture.host, accessor)).toBe(fixture.getCall(0).task);
    expect(invokeRequest(fixture.host, uncopyable)).toBe(fixture.getCall(1).task);
    expect(fixture.getCall(0).options).toBe(accessor);
    expect(fixture.getCall(1).options).toBe(uncopyable);
    expect(getter).not.toHaveBeenCalled();
    expect(selector).not.toHaveBeenCalled();

    invokeRequest(fixture.host, { url: 'https://api.example.com/time' });
    const { options } = fixture.getCall(2);
    invokeCallback(options, 'success', options, { data: null });
    expect(serverTime.now()).toBe(BASE_MS + 456);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(fixture.request).toHaveBeenCalledTimes(3);
    release?.();
  });

  it('类实例扩展选项原样旁路，保留原接收者对私有字段的访问', async () => {
    const { serverTime, internal } = await loadClock();
    const payload = {};
    const callbackResult = {};
    const user = vi.fn();
    class ExtendedOptions {
      readonly url = 'https://api.example.com/time';
      #result = callbackResult;

      success(response: unknown): object {
        user(response);
        return this.#result;
      }
    }
    const extended = new ExtendedOptions();
    const fixture = makeManualHost((options) => {
      expect(options).toBe(extended);
      expect(invokeCallback(options, 'success', options, payload)).toBe(callbackResult);
    });
    const pick = vi.fn(() => BASE_MS + 456);
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: pick });
    expect(invokeRequest(fixture.host, extended)).toBe(fixture.getCall(0).task);
    expect(user).toHaveBeenCalledExactlyOnceWith(payload);
    expect(pick).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(fixture.request).toHaveBeenCalledTimes(1);
    release?.();
  });

  it('fail 先到封口，保留失败回调的接收者、实参身份、返回值和后续成功透传', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const select = vi.fn(() => BASE_MS + 456);
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: select });
    const failure = {};
    const extra = {};
    const receiver = {};
    const result = {};
    const success = vi.fn();
    const fail = vi.fn(function (this: unknown) {
      return result;
    });
    invokeRequest(fixture.host, { url: 'https://api.example.com/time', fail, success });
    const { options } = fixture.getCall(0);
    expect(invokeCallback(options, 'fail', receiver, failure, extra)).toBe(result);
    const response = { data: null };
    invokeCallback(options, 'success', options, response);
    expect(fail.mock.contexts).toEqual([receiver]);
    expect(fail.mock.calls).toEqual([[failure, extra]]);
    expect(success).toHaveBeenCalledExactlyOnceWith(response);
    expect(select).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(0);
    release?.();
  });

  it('complete 先到封口且业务异常原样抛出，后续成功仍透传', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const select = vi.fn(() => BASE_MS + 456);
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: select });
    const error = new Error('business complete');
    const complete = vi.fn(() => {
      throw error;
    });
    const success = vi.fn();
    invokeRequest(fixture.host, { url: 'https://api.example.com/time', complete, success });
    const { options } = fixture.getCall(0);
    const payload = {};
    expect(() => invokeCallback(options, 'complete', options, payload)).toThrow(error);
    const response = { data: null };
    invokeCallback(options, 'success', options, response);
    expect(complete).toHaveBeenCalledExactlyOnceWith(payload);
    expect(success).toHaveBeenCalledExactlyOnceWith(response);
    expect(select).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(0);
    release?.();
  });

  it('保持 abort 身份，未成功的取消通过原 fail 和 complete 封口', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const select = vi.fn(() => BASE_MS + 456);
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: select });
    const success = vi.fn();
    const fail = vi.fn();
    const complete = vi.fn();
    const returned = invokeRequest(fixture.host, { url: 'https://api.example.com/time', success, fail, complete });
    const { options, task } = fixture.getCall(0);
    expect(returned).toBe(task);
    const abort = task.abort;
    task.abort();
    expect(task.abort).toBe(abort);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(fail.mock.calls[0]?.[0]).toBe(complete.mock.calls[0]?.[0]);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    invokeCallback(options, 'success', options, { data: null });
    expect(success).toHaveBeenCalledTimes(1);
    expect(select).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(0);
    release?.();
  });

  it('原请求同步抛错保持异常身份且封口捕获的成功回调', async () => {
    const error = new Error('native failure');
    const fixture = makeManualHost(() => {
      throw error;
    });
    const { serverTime, internal } = await loadClock();
    const select = vi.fn(() => BASE_MS + 456);
    const success = vi.fn();
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: select });
    let caught: unknown;
    try {
      invokeRequest(fixture.host, { url: 'https://api.example.com/time', success });
    } catch (reason) {
      caught = reason;
    }
    expect(caught).toBe(error);
    const { options } = fixture.getCall(0);
    const response = { data: null };
    invokeCallback(options, 'success', options, response);
    expect(fixture.request).toHaveBeenCalledTimes(1);
    expect(success).toHaveBeenCalledExactlyOnceWith(response);
    expect(select).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(0);
    release?.();
  });

  it('读取中同一成功重入仍按入口封口，观测时刻早于正文和选择器读取', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const events: string[] = [];
    const select = vi.fn(() => {
      vi.advanceTimersByTime(10);
      events.push('clock');
      return BASE_MS + 456;
    });
    const success = vi.fn((_response: unknown, name: string) => {
      events.push(name);
    });
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: select });
    invokeRequest(fixture.host, { url: 'https://api.example.com/time', success });
    const { options } = fixture.getCall(0);
    const response = {
      get header() {
        invokeCallback(options, 'success', options, response, 'nested');
        vi.advanceTimersByTime(20);
        return undefined;
      },
      data: null,
    };
    vi.advanceTimersByTime(500);
    invokeCallback(options, 'success', options, response, 'outer');
    expect(events).toEqual(['nested', 'clock', 'outer']);
    expect(select).toHaveBeenCalledExactlyOnceWith(null);
    expect(success.mock.calls).toEqual([
      [response, 'nested'],
      [response, 'outer'],
    ]);
    expect(serverTime.now()).toBe(BASE_MS + 486);
    expect(internal.getCalibrationSeq()).toBe(1);
    release?.();
  });

  it('选择器内末退再换配置，迟回旧成功只透传且新任务可提交', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const releases: { old?: () => void; current?: () => void } = {};
    const next = vi.fn(() => BASE_MS + 789);
    const selector = vi.fn(() => {
      releases.old?.();
      releases.current = serverTime.syncByWxRequest({ getTimestampFromBody: next });
      invokeRequest(fixture.host, { url: 'https://api.example.com/new' });
      const { options } = fixture.getCall(1);
      invokeCallback(options, 'success', options, { data: 'new' });
      return BASE_MS + 456;
    });
    releases.old = serverTime.syncByWxRequest({ getTimestampFromBody: selector });
    const success = vi.fn();
    invokeRequest(fixture.host, { url: 'https://api.example.com/old', success });
    const { options } = fixture.getCall(0);
    const old = { data: 'old' };
    invokeCallback(options, 'success', options, old);
    invokeCallback(options, 'success', options, old);
    expect(serverTime.now()).toBe(BASE_MS + 789);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(selector).toHaveBeenCalledExactlyOnceWith('old');
    expect(next).toHaveBeenCalledExactlyOnceWith('new');
    expect(success.mock.calls).toEqual([[old], [old]]);
    expect(fixture.request).toHaveBeenCalledTimes(2);
    releases.current?.();
  });

  it('配置快照和同引用共享独立句柄，冲突不写宿主或改变引用计数', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const pick = vi.fn(() => BASE_MS + 456);
    const mutable = { timestampHeader: 'X-Server-MS', getTimestampFromBody: pick };
    const options: ServerTimeSyncOptions = mutable;
    const first = serverTime.syncByWxRequest(options);
    const wrapper = fixture.host.request;
    const second = serverTime.syncByWxRequest({ timestampHeader: 'x-server-ms', getTimestampFromBody: pick });
    expect(first).toBeTypeOf('function');
    expect(second).toBeTypeOf('function');
    expect(second).not.toBe(first);
    expect(() => serverTime.syncByWxRequest()).toThrow(TypeError);
    expect(() => serverTime.syncByWxRequest({ ...options, getTimestampFromBody: () => BASE_MS + 456 })).toThrow(
      TypeError,
    );
    expect(() => serverTime.syncByWxRequest({ ...options, timestampHeader: 'Other-Server-MS' })).toThrow(TypeError);
    mutable.timestampHeader = 'Changed-Server-Ms';
    first?.();
    first?.();
    expect(fixture.host.request).toBe(wrapper);

    invokeRequest(fixture.host, { url: 'https://api.example.com/time' });
    const call = fixture.getCall(0);
    invokeCallback(call.options, 'success', call.options, { header: { 'x-server-ms': BASE_MS + 789 }, data: null });
    expect(pick).not.toHaveBeenCalled();
    expect(serverTime.now()).toBe(BASE_MS + 789);
    expect(internal.getCalibrationSeq()).toBe(1);
    second?.();
    expect(fixture.host.request).toBe(fixture.request);
    const different = serverTime.syncByWxRequest({ timestampHeader: 'Different-Server-Ms' });
    expect(different).toBeTypeOf('function');
    different?.();
  });

  it('非法字段名在无微信环境时仍抛 TypeError，合法配置则返回 undefined', async () => {
    vi.stubGlobal('wx', undefined);
    const { serverTime } = await loadClock();
    expect(() => serverTime.syncByWxRequest({ timestampHeader: 'Age' })).toThrow(TypeError);
    expect(() =>
      serverTime.syncByWxRequest({
        get getTimestampFromBody(): never {
          throw new Error('read options');
        },
      }),
    ).toThrow(TypeError);
    expect(serverTime.syncByWxRequest({ timestampHeader: 'X-Server-MS' })).toBeUndefined();
  });

  it('外层接管阻止重复绑定但保留存量转调，末退及迟回均无法再采纳', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const pick = vi.fn(() => BASE_MS + 456);
    const options = { getTimestampFromBody: pick };
    const first = serverTime.syncByWxRequest(options);
    const second = serverTime.syncByWxRequest(options);
    const installed = fixture.host.request;
    const outer = function (this: unknown, ...args: unknown[]): unknown {
      return Reflect.apply(installed, this, args);
    };
    Object.defineProperty(fixture.host, 'request', { value: outer, writable: true });
    expect(serverTime.syncByWxRequest(options)).toBeUndefined();
    expect(fixture.host.request).toBe(outer);
    first?.();
    invokeRequest(fixture.host, { url: 'https://api.example.com/time' });
    const call = fixture.getCall(0);
    invokeCallback(call.options, 'success', call.options, { data: 'live' });
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(pick).toHaveBeenCalledExactlyOnceWith('live');

    const originalOptions = { url: 'https://api.example.com/after' };
    invokeRequest(fixture.host, originalOptions);
    const late = fixture.getCall(1);
    second?.();
    expect(fixture.host.request).toBe(outer);
    invokeCallback(late.options, 'success', late.options, { data: 'late' });
    invokeRequest(fixture.host, originalOptions);
    expect(fixture.getCall(2).options).toBe(originalOptions);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(fixture.request).toHaveBeenCalledTimes(3);
  });

  it.each([
    { name: '同源跨秒', secondUrl: 'https://api.example.com:443/another', profile: {}, expected: 1020 },
    { name: '不同端口', secondUrl: 'https://api.example.com:444/another', profile: {}, expected: 1000 },
    { name: '无法归源', secondUrl: '/relative', profile: {}, expected: 1000 },
    {
      name: '可见重定向',
      secondUrl: 'https://api.example.com/another',
      profile: { redirectStart: 901, redirectEnd: 920 },
      expected: 1000,
    },
  ])('有界日期来源隔离 $name', async ({ secondUrl, profile, expected }) => {
    vi.stubGlobal('performance', { timeOrigin: BASE_MS, now: () => Date.now() - BASE_MS });
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const release = serverTime.syncByWxRequest({ getTimestampFromBody: () => undefined });
    vi.advanceTimersByTime(880);
    invokeRequest(fixture.host, { url: 'https://api.example.com/clock?trace=first' });
    const first = fixture.getCall(0);
    vi.advanceTimersByTime(19);
    invokeCallback(first.options, 'success', first.options, { header: { Date: DATE } });
    expect(serverTime.getSnapshot().time).toBe(BASE_MS);
    expect(internal.getOffset()).toBe(-899);
    vi.advanceTimersByTime(2);
    invokeRequest(fixture.host, { url: secondUrl });
    const second = fixture.getCall(1);
    vi.advanceTimersByTime(19);
    invokeCallback(second.options, 'success', second.options, {
      header: { Date: 'Thu, 01 Jan 2026 00:00:01 GMT' },
      profile,
    });
    expect(serverTime.getSnapshot().time).toBe(BASE_MS + expected);
    expect(serverTime.now()).toBe(BASE_MS + expected);
    expect(internal.getOffset()).toBe(expected - 920);
    expect(internal.getCalibrationSeq()).toBe(2);
    expect(fixture.request).toHaveBeenCalledTimes(2);
    release?.();
  });

  it('较晚发出的头事件先校时，早发迟回即使很快仍不得倒写', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const release = serverTime.syncByWxRequest({ timestampHeader: 'X-Server-MS' });
    invokeRequest(fixture.host, { url: 'https://api.example.com/first' });
    vi.advanceTimersByTime(10);
    invokeRequest(fixture.host, { url: 'https://api.example.com/second' });
    vi.advanceTimersByTime(5);
    fixture.getCall(1).task.emitHeaders({ 'X-Server-MS': String(BASE_MS + 789) });
    vi.advanceTimersByTime(4);
    fixture.getCall(0).task.emitHeaders({ 'X-Server-MS': String(BASE_MS + 456) });
    expect(serverTime.now()).toBe(BASE_MS + 793);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(fixture.getCall(0).task.getHeaderListenerCount()).toBe(0);
    expect(fixture.request).toHaveBeenCalledTimes(2);
    release?.();
  });

  describe.each(['头事件', '正文 success'])('读钟重入后的实际发起顺序（%s）', (mode) => {
    it.each([
      {
        name: 'A 先回仅入窗，拒绝较早发出的 B 迟回',
        first: 'A',
        publishesFirst: false,
        lateDateReads: 0,
        finalSequence: 1,
        finalSnapshot: 0,
        finalNow: 400,
      },
      {
        name: 'B 先回仅入窗，允许较晚发出的 A 继续收窄',
        first: 'B',
        publishesFirst: false,
        lateDateReads: 1,
        finalSequence: 2,
        finalSnapshot: 1150,
        finalNow: 1150,
      },
      {
        name: 'A 先回实际采纳，拒绝较早发出的 B 迟回',
        first: 'A',
        publishesFirst: true,
        lateDateReads: 0,
        finalSequence: 2,
        finalSnapshot: 1100,
        finalNow: 1300,
      },
      {
        name: 'B 先回实际采纳，较晚发出的 A 可观察但不跨采纳序号覆盖',
        first: 'B',
        publishesFirst: true,
        lateDateReads: 1,
        finalSequence: 2,
        finalSnapshot: 1100,
        finalNow: 1300,
      },
    ])('$name', async ({ first, publishesFirst, lateDateReads, finalSequence, finalSnapshot, finalNow }) => {
      const bodyMode = mode === '正文 success';
      let elapsed = 100;
      let reenterOnClockRead: (() => void) | undefined;
      function setTime(next: number): void {
        elapsed = next;
        vi.setSystemTime(BASE_MS + next);
      }
      setTime(elapsed);
      vi.stubGlobal('performance', {
        timeOrigin: BASE_MS,
        now() {
          const reenter = reenterOnClockRead;
          reenterOnClockRead = undefined;
          reenter?.();
          return elapsed;
        },
      });

      const sent: { id: string; at: number; abort: () => void }[] = [];
      const fixture: ReturnType<typeof makeManualHost> = makeManualHost((nativeOptions) => {
        if (typeof nativeOptions !== 'object' || nativeOptions === null || !('id' in nativeOptions)) {
          throw new Error('Missing native request identity');
        }
        const id = nativeOptions.id;
        if (typeof id !== 'string') {
          throw new Error('Missing native request id');
        }
        const { task } = fixture.getCall(sent.length);
        sent.push({ id, at: elapsed, abort: task.abort });
      });
      const { serverTime, internal } = await loadClock();
      const notifications: number[] = [];
      const stopWatching = internal.onLiveCalibrated((event) => notifications.push(event.serverTimeMs - BASE_MS));
      const release = bodyMode
        ? serverTime.syncByWxRequest({ getTimestampFromBody: () => undefined })
        : serverTime.syncByWxRequest();
      expect(release).toBeTypeOf('function');

      function send(id: string) {
        const successReturn = { id };
        const success = vi.fn((_response: unknown, _marker: object) => successReturn);
        const original = { id, url: 'https://api.example.com/time', success };
        const returned = invokeRequest(fixture.host, original);
        const call = fixture.getCall(sent.length - 1);
        expect(sent.at(-1)?.id).toBe(id);
        expect(returned).toBe(call.task);
        expect(call.task.abort).toBe(sent.at(-1)?.abort);
        if (bodyMode) {
          expect(call.options).not.toBe(original);
        } else {
          expect(call.options).toBe(original);
        }
        const businessHeaders = vi.fn((_event: { header: Record<string, string> }) => undefined);
        call.task.onHeadersReceived(businessHeaders);
        expect(call.task.getHeaderListenerCount()).toBe(bodyMode ? 1 : 2);
        return { ...call, businessHeaders, original, successReturn };
      }

      const nextSecond = 'Thu, 01 Jan 2026 00:00:01 GMT';
      function deliver(call: ReturnType<typeof send>, at: number, date: string) {
        setTime(at);
        const dateRead = vi.fn(() => date);
        const header = {
          get Date() {
            return dateRead();
          },
        };
        const payload = { header };
        const earlyHeader = bodyMode ? { Date: 'Thu, 01 Jan 2026 00:00:02 GMT' } : header;
        call.task.emitHeaders(earlyHeader);
        if (bodyMode) {
          expect(dateRead).not.toHaveBeenCalled();
        }
        const marker = {};
        expect(invokeCallback(call.options, 'success', call.options, payload, marker)).toBe(call.successReturn);
        expect(call.original.success).toHaveBeenCalledTimes(1);
        expect(call.original.success.mock.contexts[0]).toBe(call.original);
        const callbackArgs = call.original.success.mock.calls[0];
        expect(callbackArgs).toHaveLength(2);
        expect(callbackArgs?.[0]).toBe(payload);
        expect(callbackArgs?.[1]).toBe(marker);
        expect(call.businessHeaders).toHaveBeenCalledTimes(1);
        expect(call.businessHeaders.mock.calls[0]?.[0].header).toBe(earlyHeader);
        expect(call.task.getHeaderListenerCount()).toBe(1);
        call.task.offHeadersReceived(call.businessHeaders);
        expect(call.task.getHeaderListenerCount()).toBe(0);
        return dateRead;
      }

      const seed = send('seed');
      expect(deliver(seed, 100, DATE)).toHaveBeenCalledTimes(1);
      const seedSnapshot = serverTime.getSnapshot();
      expect(seedSnapshot.time).toBe(BASE_MS);
      expect(internal.getCalibrationSeq()).toBe(1);

      setTime(200);
      let nested: ReturnType<typeof send> | undefined;
      reenterOnClockRead = () => {
        nested = send('B');
        setTime(201);
      };
      const outer = send('A');
      if (nested === undefined) {
        throw new Error('The clock read did not dispatch B');
      }
      expect(sent.map(({ id, at }) => [id, at])).toEqual([
        ['seed', 100],
        ['B', 200],
        ['A', 201],
      ]);

      const firstResponse = first === 'A' ? outer : nested;
      const lateResponse = first === 'A' ? nested : outer;
      expect(deliver(firstResponse, 300, publishesFirst ? nextSecond : DATE)).toHaveBeenCalledTimes(1);
      const firstSnapshot = serverTime.getSnapshot();
      if (publishesFirst) {
        // [700, 900) 的中点偏移是 800，r=300 时发布 T+1100。
        expect(firstSnapshot).not.toBe(seedSnapshot);
        expect(firstSnapshot.time).toBe(BASE_MS + 1100);
        expect(internal.getCalibrationSeq()).toBe(2);
      } else {
        expect(firstSnapshot).toBe(seedSnapshot);
        expect(serverTime.now()).toBe(BASE_MS + 200);
        expect(internal.getCalibrationSeq()).toBe(1);
      }

      const dateRead = deliver(lateResponse, 500, nextSecond);
      expect.soft(dateRead).toHaveBeenCalledTimes(lateDateReads);
      expect.soft(internal.getCalibrationSeq()).toBe(finalSequence);
      expect.soft(serverTime.getSnapshot().time - BASE_MS).toBe(finalSnapshot);
      expect.soft(serverTime.now() - BASE_MS).toBe(finalNow);
      if (!publishesFirst && first === 'B') {
        expect.soft(serverTime.getSnapshot()).not.toBe(firstSnapshot);
        expect.soft(notifications).toEqual([0, 1000]);
      } else {
        expect.soft(serverTime.getSnapshot()).toBe(firstSnapshot);
        expect.soft(notifications).toEqual(publishesFirst ? [0, 1000] : [0]);
      }
      expect(fixture.request).toHaveBeenCalledTimes(3);
      stopWatching();
      release?.();
      expect(fixture.host.request).toBe(fixture.request);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('头读取器同步再次派发，先占位后只采外层且两个业务头事件均透传', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const release = serverTime.syncByWxRequest({ timestampHeader: 'X-Server-MS' });
    invokeRequest(fixture.host, { url: 'https://api.example.com/time' });
    const { task } = fixture.getCall(0);
    const business = vi.fn((_event: { header: Record<string, string> }) => undefined);
    task.onHeadersReceived(business);
    const nested = { 'X-Server-MS': String(BASE_MS + 456) };
    const outer = {
      get 'X-Server-MS'() {
        task.emitHeaders(nested);
        return String(BASE_MS + 789);
      },
    };
    task.emitHeaders(outer);
    expect(serverTime.now()).toBe(BASE_MS + 789);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(business).toHaveBeenCalledTimes(2);
    expect(business.mock.calls[0]?.[0].header).toBe(nested);
    expect(business.mock.calls[1]?.[0].header).toBe(outer);
    expect(task.getHeaderListenerCount()).toBe(1);
    release?.();
  });

  it('正文时可观察的 Age 拒绝整份响应，业务收到原对象且未读 data', async () => {
    const fixture = makeManualHost();
    const { serverTime, internal } = await loadClock();
    const pick = vi.fn(() => BASE_MS + 456);
    const release = serverTime.syncByWxRequest({ timestampHeader: 'X-Server-MS', getTimestampFromBody: pick });
    const success = vi.fn();
    const readBody = vi.fn(() => ({ ms: BASE_MS + 456 }));
    invokeRequest(fixture.host, { url: 'https://api.example.com/time', success });
    const { options } = fixture.getCall(0);
    const response = Object.defineProperty({ header: { Age: '0', 'X-Server-MS': BASE_MS + 789 } }, 'data', {
      get: readBody,
    });
    invokeCallback(options, 'success', options, response);
    expect(success).toHaveBeenCalledTimes(1);
    expect(success.mock.calls[0]?.[0]).toBe(response);
    expect(readBody).not.toHaveBeenCalled();
    expect(pick).not.toHaveBeenCalled();
    expect(internal.getCalibrationSeq()).toBe(0);
    release?.();
  });

  it('读取宿主时安装占位分出同配置句柄，冲突抛错且只安装一层', async () => {
    const { serverTime, internal } = await loadClock();
    const original = vi.fn(() => createMockRequestTask(1, { url: 'native-task' }));
    const target = { request: original };
    const config = { timestampHeader: 'X-Server-MS' };
    const reentered: { release?: () => void } = {};
    let probing = true;
    const getHost = vi.fn(() => {
      if (probing) {
        probing = false;
        reentered.release = serverTime.syncByWxRequest({ timestampHeader: 'x-server-ms' });
        expect(() => serverTime.syncByWxRequest()).toThrow(TypeError);
      }
      return target;
    });
    vi.stubGlobal('wx', undefined);
    Object.defineProperty(globalThis, 'wx', { get: getHost, configurable: true });
    const release = serverTime.syncByWxRequest(config);
    expect(release).toBeTypeOf('function');
    expect(reentered.release).toBeTypeOf('function');
    const wrapper = target.request;
    expect(wrapper).not.toBe(original);
    release?.();
    expect(target.request).toBe(wrapper);
    const task = target.request();
    task.emitHeaders({ 'X-Server-MS': String(BASE_MS + 123) });
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(original).toHaveBeenCalledTimes(1);
    reentered.release?.();
    expect(target.request).toBe(original);
  });

  it('末退读取属性时重入无法叠装，恢复后可换配置且不复活旧代', async () => {
    const { serverTime, internal } = await loadClock();
    const task = createMockRequestTask(1, { url: 'native-task' });
    const original = vi.fn(() => task);
    const raw = { request: original };
    let releasing = false;
    const reentry: { release?: () => void } = {};
    const proxy = new Proxy(raw, {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'request' && releasing) {
          releasing = false;
          reentry.release = serverTime.syncByWxRequest();
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    vi.stubGlobal('wx', proxy);
    const release = serverTime.syncByWxRequest();
    const wrapped = raw.request;
    const requestOptions = { url: 'https://api.example.com/time' };
    expect(invokeRequest(proxy, requestOptions)).toBe(task);
    releasing = true;
    release?.();
    expect(reentry.release).toBeUndefined();
    expect(raw.request).toBe(original);
    task.emitHeaders({ Date: DATE });
    expect(task.getHeaderListenerCount()).toBe(0);
    Reflect.apply(wrapped, proxy, [requestOptions]);
    expect(internal.getCalibrationSeq()).toBe(0);
    expect(original).toHaveBeenCalledTimes(2);
    const next = serverTime.syncByWxRequest({ timestampHeader: 'X-Server-MS' });
    expect(next).toBeTypeOf('function');
    expect(raw.request).not.toBe(wrapped);
    expect(invokeRequest(proxy, requestOptions)).toBe(task);
    task.emitHeaders({ 'X-Server-MS': String(BASE_MS + 789) });
    expect(serverTime.now()).toBe(BASE_MS + 789);
    expect(internal.getCalibrationSeq()).toBe(1);
    next?.();
    expect(raw.request).toBe(original);
  });

  it('代理安装写入后抛错时回滚，安装中调用只透传且旧暂存句柄不影响重装', async () => {
    const { serverTime, internal } = await loadClock();
    const task = createMockRequestTask(1, { url: 'native-task' });
    const request = vi.fn(() => task);
    const raw = { request };
    const config = { getTimestampFromBody: vi.fn(() => BASE_MS + 456) };
    const reentered: { release?: () => void } = {};
    const business = { url: 'https://api.example.com/time', success: vi.fn() };
    let fail = true;
    const host = new Proxy(raw, {
      defineProperty(target, key, descriptor) {
        const result = Reflect.defineProperty(target, key, descriptor);
        if (key === 'request' && fail) {
          fail = false;
          reentered.release = serverTime.syncByWxRequest(config);
          expect(invokeRequest(target, business)).toBe(task);
          throw new Error('written before failure');
        }
        return result;
      },
    });
    vi.stubGlobal('wx', host);
    expect(serverTime.syncByWxRequest(config)).toBeUndefined();
    expect(reentered.release).toBeTypeOf('function');
    expect(raw.request).toBe(request);
    expect(request.mock.calls).toEqual([[business]]);
    expect(config.getTimestampFromBody).not.toHaveBeenCalled();

    const release = serverTime.syncByWxRequest(config);
    const wrapper = raw.request;
    expect(release).toBeTypeOf('function');
    expect(wrapper).not.toBe(request);
    reentered.release?.();
    expect(raw.request).toBe(wrapper);
    expect(internal.getCalibrationSeq()).toBe(0);
    release?.();
    expect(raw.request).toBe(request);
  });
});
