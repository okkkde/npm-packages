import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockRequestTask, installMiniProgramEnv } from './mock-miniprogram.js';
import type { MockMiniProgramEnv, MockRequestOptions, MockRequestTask } from './mock-miniprogram.js';

const SAMPLE_DATE_1 = 'Thu, 01 Jan 2026 00:00:10 GMT';
const SAMPLE_MS_1 = Date.UTC(2026, 0, 1, 0, 0, 10);
const SAMPLE_DATE_2 = 'Thu, 01 Jan 2026 00:00:25 GMT';
const SAMPLE_MS_2 = Date.UTC(2026, 0, 1, 0, 0, 25);

type MiniProgramModule = typeof import('../../../packages/use-server-time/src/miniprogram/index.js');
type CoreModule = typeof import('../../../packages/use-server-time/src/core/index.js');

async function loadFreshMiniProgramModule(): Promise<{
  mp: MiniProgramModule;
  core: CoreModule;
}> {
  vi.resetModules();
  const [mp, core] = await Promise.all([
    import('../../../packages/use-server-time/src/miniprogram/index.js'),
    import('../../../packages/use-server-time/src/core/index.js'),
  ]);
  return { mp, core };
}

function isMockRequestTask(value: unknown): value is MockRequestTask {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'number' &&
    'abort' in value &&
    typeof value.abort === 'function'
  );
}

function callWxRequest(wxObj: Record<string, unknown>, options: MockRequestOptions): MockRequestTask {
  const fn = wxObj['request'];
  if (typeof fn !== 'function') {
    throw new Error('wx.request is not a function');
  }
  const result: unknown = Reflect.apply(fn, wxObj, [options]);
  if (!isMockRequestTask(result)) {
    throw new Error('wx.request did not return a mock task');
  }
  return result;
}

describe('微信小程序 syncByWxRequest（4.1 & 4.2）', () => {
  let env: MockMiniProgramEnv | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, 0));
  });

  afterEach(() => {
    env?.restore();
    env = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('导入时不修改 wx.request、不发请求、不启表；显式安装后支持跨模块请求并保留监听顺序、去重、移除、原任务身份与请求计数', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const originalRequest = env.wx['request'];

    const {
      mp: { serverTime },
      core: { getCoreClockInternal },
    } = await loadFreshMiniProgramModule();
    const internal = getCoreClockInternal(serverTime);

    expect(env.wx['request']).toBe(originalRequest);
    expect(env.requestCallCount()).toBe(0);
    expect(internal?.hasActiveTimer()).toBe(false);

    const unbind = serverTime.syncByWxRequest();
    expect(typeof unbind).toBe('function');
    expect(env.wx['request']).not.toBe(originalRequest);
    expect(env.requestCallCount()).toBe(0);
    expect(internal?.hasActiveTimer()).toBe(false);

    const events: string[] = [];
    const listenerA = (): void => {
      events.push('A');
    };
    const listenerB = (): void => {
      events.push('B');
    };
    const listenerC = (): void => {
      events.push('C');
    };
    const listenerDupA1 = (): void => {
      events.push('dupA1');
    };
    const listenerDupA2 = (): void => {
      events.push('dupA2');
    };

    const calibrationEvents: number[] = [];
    const stopCalibWatch = internal?.onLiveCalibrated((event) => {
      events.push('clock');
      calibrationEvents.push(event.serverTimeMs);
    });

    const invokeRequest = env.wx['request'];
    expect(typeof invokeRequest).toBe('function');
    if (typeof invokeRequest !== 'function') {
      throw new Error('wx.request should be callable');
    }

    const returnedTask: unknown = Reflect.apply(invokeRequest, env.wx, [
      {
        url: 'https://api.example.com/order',
        success: () => {
          events.push('success');
        },
        complete: () => {
          events.push('complete');
        },
      },
    ]);

    expect(env.requestCallCount()).toBe(1);
    const createdTask = env.requestTasks[0];
    expect(createdTask).toBeDefined();
    expect(returnedTask).toBe(createdTask);

    if (createdTask !== undefined) {
      createdTask.onHeadersReceived(listenerA);
      createdTask.onHeadersReceived(listenerA); // 同引用去重
      createdTask.onHeadersReceived(listenerB);
      createdTask.onHeadersReceived(listenerC);
      createdTask.offHeadersReceived(listenerB); // 单独移除 B
      createdTask.onHeadersReceived(listenerB); // 移除后再加回，排到末尾
      createdTask.onHeadersReceived(listenerDupA1);
      createdTask.onHeadersReceived(listenerDupA2);

      // 连续两次响应头事件，本包最多采纳一次有效样本，且不会在 success 再次采纳
      createdTask.emitHeaders({ Date: SAMPLE_DATE_1 });
      createdTask.succeed(200, { Date: SAMPLE_DATE_2 });
    }

    expect(calibrationEvents).toEqual([SAMPLE_MS_1]);
    expect(serverTime.now()).toBe(SAMPLE_MS_1);
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(true);
    expect(events).toEqual([
      'clock',
      'A',
      'C',
      'B',
      'dupA1',
      'dupA2',
      'A',
      'C',
      'B',
      'dupA1',
      'dupA2',
      'success',
      'complete',
    ]);
    expect(env.requestCallCount()).toBe(1);
    expect(internal?.hasActiveTimer()).toBe(false);

    stopCalibWatch?.();
    unbind?.();
    expect(env.wx['request']).toBe(originalRequest);
  });

  it('支持 404 有效 Date；取消无响应头不校时；同步异常与 this/参数原样透出；业务无参清空监听、提前保存原函数和无监听能力任务均不阻断且支持手动校时', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const savedBeforeInstall = env.wx['request'];
    const {
      mp: { serverTime },
    } = await loadFreshMiniProgramModule();
    const unbind = serverTime.syncByWxRequest();
    expect(typeof unbind).toBe('function');

    // 1. 提前保存的原函数绕过包装，不自动校时
    let bypassSuccessCount = 0;
    if (typeof savedBeforeInstall === 'function') {
      Reflect.apply(savedBeforeInstall, env.wx, [
        {
          url: 'https://api.example.com/bypass',
          success: () => {
            bypassSuccessCount += 1;
          },
        },
      ]);
    }
    env.requestTasks[0]?.succeed(200, { Date: SAMPLE_DATE_1 });
    expect(bypassSuccessCount).toBe(1);
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(false);

    // 2. 取消请求且无响应头时不校时
    const wrappedRequest = env.wx['request'];
    if (typeof wrappedRequest !== 'function') {
      throw new Error('wrapped request missing');
    }
    let abortFailed = false;
    Reflect.apply(wrappedRequest, env.wx, [
      {
        url: 'https://api.example.com/abort',
        fail: () => {
          abortFailed = true;
        },
      },
    ]);
    env.requestTasks[1]?.abort();
    expect(abortFailed).toBe(true);
    expect(env.requestTasks[1]?.aborted).toBe(true);
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(false);

    // 3. 业务调用无参 offHeadersReceived() 清空全部监听，仅走业务回调不校时，不发额外请求
    let clearedSuccessCount = 0;
    Reflect.apply(wrappedRequest, env.wx, [
      {
        url: 'https://api.example.com/clear-all',
        success: () => {
          clearedSuccessCount += 1;
        },
      },
    ]);
    env.requestTasks[2]?.offHeadersReceived();
    env.requestTasks[2]?.succeed(200, { Date: SAMPLE_DATE_1 });
    expect(clearedSuccessCount).toBe(1);
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(false);
    expect(env.requestCallCount()).toBe(3);

    // 4. 404 响应带有效 Date 可正常采纳
    Reflect.apply(wrappedRequest, env.wx, [{ url: 'https://api.example.com/not-found' }]);
    env.requestTasks[3]?.succeed(404, { Date: SAMPLE_DATE_1 });
    expect(serverTime.now()).toBe(SAMPLE_MS_1);
    expect(serverTime.getSnapshot().isRelativeAccurate).toBe(true);

    unbind?.();

    // 5. 同步异常与 this 接收者、参数透传
    env.restore();
    const syncError = new Error('wx.request sync boom');
    env = installMiniProgramEnv({ sdkVersion: '3.18.3', requestThrows: syncError });
    const receivedThis: unknown[] = [];
    const receivedArgs: unknown[][] = [];
    const customHost = env.wx;
    customHost['request'] = function (this: unknown, ...args: unknown[]): never {
      receivedThis.push(this);
      receivedArgs.push(args);
      throw syncError;
    };
    const { mp: mod2 } = await loadFreshMiniProgramModule();
    const unbind2 = mod2.serverTime.syncByWxRequest();
    expect(typeof unbind2).toBe('function');
    const wrapped2 = customHost['request'];
    expect(() => {
      if (typeof wrapped2 === 'function') {
        Reflect.apply(wrapped2, customHost, [{ url: 'https://api.example.com/boom' }, 'extra']);
      }
    }).toThrow(syncError);
    expect(receivedThis).toEqual([customHost]);
    expect(receivedArgs).toEqual([[{ url: 'https://api.example.com/boom' }, 'extra']]);
    unbind2?.();

    // 6. 任务缺少 onHeadersReceived 或注册抛错均不影响原任务返回，手动 syncByHeaders 仍可用
    env.restore();
    env = installMiniProgramEnv({ sdkVersion: '3.18.3', omitTaskOnHeadersReceived: true });
    const { mp: mod3 } = await loadFreshMiniProgramModule();
    const unbind3 = mod3.serverTime.syncByWxRequest();
    const wrapped3 = env.wx['request'];
    if (typeof wrapped3 === 'function') {
      const taskNoListener: unknown = Reflect.apply(wrapped3, env.wx, [{ url: 'https://api.example.com/no-listener' }]);
      expect(taskNoListener).toBe(env.requestTasks[0]);
    }
    expect(mod3.serverTime.getSnapshot().isRelativeAccurate).toBe(false);
    expect(mod3.serverTime.syncByHeaders({ Date: SAMPLE_DATE_2 })).toBe(true);
    expect(mod3.serverTime.now()).toBe(SAMPLE_MS_2);
    unbind3?.();

    env.restore();
    env = installMiniProgramEnv({
      sdkVersion: '3.18.3',
      taskOnHeadersReceivedThrows: new Error('register header listener boom'),
    });
    const { mp: mod4 } = await loadFreshMiniProgramModule();
    const unbind4 = mod4.serverTime.syncByWxRequest();
    const wrapped4 = env.wx['request'];
    if (typeof wrapped4 === 'function') {
      const taskThrowListener: unknown = Reflect.apply(wrapped4, env.wx, [
        { url: 'https://api.example.com/throw-listener' },
      ]);
      expect(taskThrowListener).toBe(env.requestTasks[0]);
    }
    expect(mod4.serverTime.getSnapshot().isRelativeAccurate).toBe(false);
    unbind4?.();
  });

  it('不可写且不可配置或不可配置访问器时安装失败返回 undefined 且保持原方法，手动校时始终可用', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const lockedFn = (): MockRequestTask => createMockRequestTask(1, { url: 'locked' });
    Object.defineProperty(env.wx, 'request', {
      value: lockedFn,
      writable: false,
      enumerable: true,
      configurable: false,
    });

    const {
      mp: { serverTime },
    } = await loadFreshMiniProgramModule();
    expect(serverTime.syncByWxRequest()).toBeUndefined();
    expect(env.wx['request']).toBe(lockedFn);
    expect(serverTime.syncByHeaders({ Date: SAMPLE_DATE_1 })).toBe(true);
    expect(serverTime.now()).toBe(SAMPLE_MS_1);

    // 不可配置访问器
    env.restore();
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    Object.defineProperty(env.wx, 'request', {
      get: () => lockedFn,
      enumerable: true,
      configurable: false,
    });
    const { mp: mod2 } = await loadFreshMiniProgramModule();
    expect(mod2.serverTime.syncByWxRequest()).toBeUndefined();
    expect(env.wx['request']).toBe(lockedFn);

    // wx 缺失、不可扩展对象继承属性与 defineProperty 抛错（Proxy 拒绝）
    env.restore();
    Reflect.deleteProperty(globalThis, 'wx');
    const { mp: mod3 } = await loadFreshMiniProgramModule();
    expect(mod3.serverTime.syncByWxRequest()).toBeUndefined();
    expect(mod3.serverTime.syncByTimestamp(SAMPLE_MS_1)).toBe(true);

    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const sealedChild: Record<string, unknown> = {};
    Object.setPrototypeOf(sealedChild, { request: lockedFn });
    Object.preventExtensions(sealedChild);
    Object.defineProperty(globalThis, 'wx', {
      value: sealedChild,
      writable: true,
      configurable: true,
    });
    const { mp: mod4 } = await loadFreshMiniProgramModule();
    expect(mod4.serverTime.syncByWxRequest()).toBeUndefined();
    expect(sealedChild['request']).toBe(lockedFn);

    const rejectingProxy = new Proxy(
      { request: lockedFn },
      {
        defineProperty(): boolean {
          throw new TypeError('defineProperty blocked');
        },
      },
    );
    Object.defineProperty(globalThis, 'wx', {
      value: rejectingProxy,
      writable: true,
      configurable: true,
    });
    const { mp: mod5 } = await loadFreshMiniProgramModule();
    expect(mod5.serverTime.syncByWxRequest()).toBeUndefined();
    expect(rejectingProxy.request).toBe(lockedFn);
  });

  it('重复安装共享一层包装、交叉幂等解绑、旧句柄不伤新安装、外部再次包装时不夺权且在途响应晚到不校时', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const originalRequest = env.wx['request'];
    const {
      mp: { serverTime },
    } = await loadFreshMiniProgramModule();

    const unbind1 = serverTime.syncByWxRequest();
    const firstWrapped = env.wx['request'];
    const unbind2 = serverTime.syncByWxRequest();
    expect(env.wx['request']).toBe(firstWrapped); // 仅一层包装

    // 发起一个在途请求，解绑后再收到响应头
    if (typeof firstWrapped === 'function') {
      Reflect.apply(firstWrapped, env.wx, [{ url: 'https://api.example.com/in-flight' }]);
    }
    const inFlightTask = env.requestTasks[0];

    // 外部代码再次包装 wx.request
    const outerWrapped = function (this: unknown, ...args: unknown[]): unknown {
      if (typeof firstWrapped === 'function') {
        return Reflect.apply(firstWrapped, this, args);
      }
      return undefined;
    };
    env.wx['request'] = outerWrapped;

    // 交叉幂等解绑
    unbind1?.();
    unbind1?.(); // 重复调用幂等，unbind2 仍有效
    expect(env.wx['request']).toBe(outerWrapped);

    // 此时 unbind2 仍活跃，通过外部包装发请求仍可校时
    Reflect.apply(outerWrapped, env.wx, [{ url: 'https://api.example.com/while-active' }]);
    env.requestTasks[1]?.succeed(200, { Date: SAMPLE_DATE_1 });
    expect(serverTime.now()).toBe(SAMPLE_MS_1);

    // 最后一次解绑：不得覆写外部后装函数，且使在途旧回调与旧包装失效
    unbind2?.();
    unbind2?.();
    expect(env.wx['request']).toBe(outerWrapped);

    // 在途请求晚到不得再次校时
    inFlightTask?.succeed(200, { Date: SAMPLE_DATE_2 });
    expect(serverTime.now()).toBe(SAMPLE_MS_1);

    // 通过外部后装函数再次发请求，旧包装只透传不校时
    Reflect.apply(outerWrapped, env.wx, [{ url: 'https://api.example.com/after-unbind' }]);
    env.requestTasks[2]?.succeed(200, { Date: SAMPLE_DATE_2 });
    expect(serverTime.now()).toBe(SAMPLE_MS_1);

    // 恢复原函数后重新安装，旧句柄不得影响新绑定
    env.wx['request'] = originalRequest;
    const unbind3 = serverTime.syncByWxRequest();
    expect(typeof unbind3).toBe('function');
    unbind1?.();
    unbind2?.();
    const reWrapped = env.wx['request'];
    expect(reWrapped).not.toBe(originalRequest);
    if (typeof reWrapped === 'function') {
      Reflect.apply(reWrapped, env.wx, [{ url: 'https://api.example.com/rebound' }]);
    }
    env.requestTasks[3]?.succeed(200, { Date: SAMPLE_DATE_2 });
    expect(serverTime.now()).toBe(SAMPLE_MS_2);

    unbind3?.();
    expect(env.wx['request']).toBe(originalRequest);
  });

  it('完整恢复可配置访问器、不可配置可写属性以及原型继承属性描述符（不修改原型）', async () => {
    // 1. 原型继承属性
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const protoFn = (): MockRequestTask => createMockRequestTask(1, { url: 'proto' });
    const proto = { request: protoFn };
    const inheritedWx: Record<string, unknown> = {};
    Object.setPrototypeOf(inheritedWx, proto);
    Object.defineProperty(globalThis, 'wx', {
      value: inheritedWx,
      writable: true,
      enumerable: true,
      configurable: true,
    });

    const { mp: mod1 } = await loadFreshMiniProgramModule();
    const unbindProto = mod1.serverTime.syncByWxRequest();
    expect(typeof unbindProto).toBe('function');
    expect(proto.request).toBe(protoFn); // 绝不修改原型
    expect(Object.prototype.hasOwnProperty.call(inheritedWx, 'request')).toBe(true);
    unbindProto?.();
    expect(Object.prototype.hasOwnProperty.call(inheritedWx, 'request')).toBe(false);
    expect(inheritedWx['request']).toBe(protoFn);

    // 2. 不可配置但可写数据属性
    const nonConfigWritableWx: Record<string, unknown> = {};
    Object.defineProperty(nonConfigWritableWx, 'request', {
      value: protoFn,
      writable: true,
      enumerable: true,
      configurable: false,
    });
    Object.defineProperty(globalThis, 'wx', {
      value: nonConfigWritableWx,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const { mp: mod2 } = await loadFreshMiniProgramModule();
    const unbindWritable = mod2.serverTime.syncByWxRequest();
    expect(typeof unbindWritable).toBe('function');
    expect(nonConfigWritableWx['request']).not.toBe(protoFn);
    unbindWritable?.();
    expect(nonConfigWritableWx['request']).toBe(protoFn);

    // 3. 可配置访问器属性
    const accessorWx: Record<string, unknown> = {};
    const getter = (): (() => MockRequestTask) => protoFn;
    Object.defineProperty(accessorWx, 'request', {
      get: getter,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'wx', {
      value: accessorWx,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    const { mp: mod3 } = await loadFreshMiniProgramModule();
    const unbindAccessor = mod3.serverTime.syncByWxRequest();
    expect(typeof unbindAccessor).toBe('function');
    unbindAccessor?.();
    const restoredDesc = Object.getOwnPropertyDescriptor(accessorWx, 'request');
    expect(restoredDesc?.get).toBe(getter);
    expect(restoredDesc?.enumerable).toBe(false);
    expect(restoredDesc?.configurable).toBe(true);
  });

  it('读取 result.header 时末次解绑，旧回包不改变快照或通知，业务监听仍工作', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const originalTask = createMockRequestTask(1, { url: 'https://api.example.com/header-getter' });
    const register = originalTask.onHeadersReceived;
    const captured: { receiveHeaders?: (result: unknown) => void } = {};
    Object.defineProperty(originalTask, 'onHeadersReceived', {
      value(listener: (result: unknown) => void) {
        captured.receiveHeaders ??= listener;
        register(listener);
      },
    });
    const originalRequest = vi.fn(() => originalTask);
    env.wx['request'] = originalRequest;
    const {
      mp: { serverTime },
    } = await loadFreshMiniProgramModule();
    const unbind = serverTime.syncByWxRequest();
    expect(unbind).toBeTypeOf('function');
    const task = callWxRequest(env.wx, originalTask.options);
    const businessListener = vi.fn();
    task.onHeadersReceived(businessListener);
    const notify = vi.fn();
    const stop = serverTime.subscribe(notify);
    const originalSnapshot = serverTime.getSnapshot();
    const { receiveHeaders } = captured;
    if (receiveHeaders === undefined) {
      throw new Error('wx.request wrapper did not attach a header listener');
    }

    receiveHeaders({
      get header() {
        unbind?.();
        return { Date: SAMPLE_DATE_1 };
      },
    });
    expect.soft(serverTime.getSnapshot()).toBe(originalSnapshot);
    expect.soft(notify).not.toHaveBeenCalled();
    expect(task).toBe(originalTask);
    expect(originalRequest).toHaveBeenCalledTimes(1);
    expect(env.wx['request']).toBe(originalRequest);
    task.emitHeaders({ Date: SAMPLE_DATE_2 });
    expect(businessListener).toHaveBeenCalledTimes(1);
    expect.soft(serverTime.getSnapshot()).toBe(originalSnapshot);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('读取 Date 时末次解绑并重绑，新会话样本优先且旧任务保留业务监听', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const wx = env.wx;
    const originalRequest = wx['request'];
    const {
      mp: { serverTime },
      core: { getCoreClockInternal },
    } = await loadFreshMiniProgramModule();
    const unbind = serverTime.syncByWxRequest();
    expect(unbind).toBeTypeOf('function');
    const task = callWxRequest(wx, { url: 'https://api.example.com/old-task' });
    expect(task).toBe(env.requestTasks[0]);
    const businessListener = vi.fn();
    task.onHeadersReceived(businessListener);
    const calibrations: number[] = [];
    const stopWatching = getCoreClockInternal(serverTime)?.onLiveCalibrated((event) => {
      calibrations.push(event.serverTimeMs);
    });
    const newBinding: { release: (() => void) | undefined } = { release: undefined };

    task.emitHeaders({
      get Date() {
        unbind?.();
        newBinding.release = serverTime.syncByWxRequest();
        const newTask = callWxRequest(wx, { url: 'https://api.example.com/new-task' });
        newTask.emitHeaders({ Date: SAMPLE_DATE_2 });
        return SAMPLE_DATE_1;
      },
    });
    expect(newBinding.release).toBeTypeOf('function');
    expect.soft(calibrations).toEqual([SAMPLE_MS_2]);
    expect.soft(serverTime.getSnapshot()).toEqual({ time: SAMPLE_MS_2, isRelativeAccurate: true });
    expect(businessListener).toHaveBeenCalledTimes(1);
    expect(env.requestCallCount()).toBe(2);
    newBinding.release?.();
    expect(wx['request']).toBe(originalRequest);
    stopWatching?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('首次校时通知中同一任务再次触发有效 Date，只采纳首次并保留两次业务通知', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const {
      mp: { serverTime },
      core: { getCoreClockInternal },
    } = await loadFreshMiniProgramModule();
    const unbind = serverTime.syncByWxRequest();
    expect(unbind).toBeTypeOf('function');
    const task = callWxRequest(env.wx, { url: 'https://api.example.com/reentrant-headers' });
    expect(task).toBe(env.requestTasks[0]);
    const businessListener = vi.fn();
    task.onHeadersReceived(businessListener);
    const calibrations: number[] = [];
    const stopWatching = getCoreClockInternal(serverTime)?.onLiveCalibrated((event) => {
      calibrations.push(event.serverTimeMs);
    });
    const notify = vi.fn().mockImplementationOnce(() => {
      task.emitHeaders({ Date: SAMPLE_DATE_2 });
    });
    const stop = serverTime.subscribe(notify);

    task.emitHeaders({ Date: SAMPLE_DATE_1 });
    expect.soft(calibrations).toEqual([SAMPLE_MS_1]);
    expect.soft(serverTime.getSnapshot()).toEqual({ time: SAMPLE_MS_1, isRelativeAccurate: true });
    expect.soft(notify).toHaveBeenCalledTimes(1);
    expect(businessListener).toHaveBeenCalledTimes(2);
    expect(task.getHeaderListenerCount()).toBe(1);
    expect(env.requestCallCount()).toBe(1);
    stop();
    stopWatching?.();
    unbind?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('读取 Date 时仅解绑一份共享包装，同一任务仍采纳有效样本', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const originalRequest = env.wx['request'];
    const {
      mp: { serverTime },
    } = await loadFreshMiniProgramModule();
    const releaseFirst = serverTime.syncByWxRequest();
    const wrapper = env.wx['request'];
    const releaseLast = serverTime.syncByWxRequest();
    expect(releaseFirst).toBeTypeOf('function');
    expect(releaseLast).toBeTypeOf('function');
    const task = callWxRequest(env.wx, { url: 'https://api.example.com/partial-release' });
    const businessListener = vi.fn();
    task.onHeadersReceived(businessListener);

    task.emitHeaders({
      get Date() {
        releaseFirst?.();
        return SAMPLE_DATE_1;
      },
    });
    expect(serverTime.getSnapshot()).toEqual({ time: SAMPLE_MS_1, isRelativeAccurate: true });
    expect(env.wx['request']).toBe(wrapper);
    expect(businessListener).toHaveBeenCalledTimes(1);
    expect(task.getHeaderListenerCount()).toBe(1);
    releaseLast?.();
    expect(env.wx['request']).toBe(originalRequest);
    expect(env.requestCallCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('同一任务首包 Date 无效，第二包有效样本仍可采纳，随后仅保留业务监听', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const {
      mp: { serverTime },
    } = await loadFreshMiniProgramModule();
    const unbind = serverTime.syncByWxRequest();
    expect(unbind).toBeTypeOf('function');
    const task = callWxRequest(env.wx, { url: 'https://api.example.com/retry-header' });
    const businessListener = vi.fn();
    task.onHeadersReceived(businessListener);
    const originalSnapshot = serverTime.getSnapshot();

    task.emitHeaders({ Date: 'invalid' });
    expect(serverTime.getSnapshot()).toBe(originalSnapshot);
    expect(task.getHeaderListenerCount()).toBe(2);
    task.emitHeaders({ Date: SAMPLE_DATE_2 });
    expect(serverTime.getSnapshot()).toEqual({ time: SAMPLE_MS_2, isRelativeAccurate: true });
    expect(task.getHeaderListenerCount()).toBe(1);
    expect(businessListener).toHaveBeenCalledTimes(2);
    expect(env.requestCallCount()).toBe(1);
    unbind?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 避免未使用的辅助函数告警
  it('校验辅助调用与空任务返回不抛错', async () => {
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });
    const {
      mp: { serverTime },
    } = await loadFreshMiniProgramModule();
    const unbind = serverTime.syncByWxRequest();
    const task = callWxRequest(env.wx, { url: 'https://api.example.com/helper' });
    expect(task.id).toBe(1);
    unbind?.();
  });
});
