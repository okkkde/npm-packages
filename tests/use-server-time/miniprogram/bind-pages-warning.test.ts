import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMiniProgramEnv } from './mock-miniprogram.js';
import type { MockMiniProgramEnv } from './mock-miniprogram.js';

type MiniProgramModule = typeof import('../../../packages/use-server-time/src/miniprogram/index.js');

async function loadFreshMiniProgramModule(): Promise<MiniProgramModule> {
  vi.resetModules();
  return import('../../../packages/use-server-time/src/miniprogram/index.js');
}

describe('微信小程序 bindPages() 失败开发者警告（4.6）', () => {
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

  it('基础库低于 2.9.2 时提示升级或调用 serverTime.now()，不推荐不可用的 serverTimeBehavior，不弹窗', async () => {
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: unknown) => {
      warnings.push(String(msg));
    });

    env = installMiniProgramEnv({ sdkVersion: '2.9.1' });
    const { serverTime } = await loadFreshMiniProgramModule();

    expect(serverTime.bindPages()).toBeUndefined();
    expect(warnings).toHaveLength(1);
    const message = warnings[0] ?? '';
    expect(message).toContain('@okkkde/use-server-time');
    expect(message).toContain('bindPages()');
    expect(message).toContain('2.9.1');
    expect(message).toContain('3.5.5');
    expect(message).toContain('serverTime.now()');
    expect(message).not.toContain('serverTimeBehavior');
    expect(env.showModalCallCount()).toBe(0);
    expect(env.showToastCallCount()).toBe(0);
  });

  it('基础库在 2.9.2 至 3.5.5 之前时提示使用 behaviors: [serverTimeBehavior] 并支持 getSystemInfoSync 兜底读版本', async () => {
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: unknown) => {
      warnings.push(String(msg));
    });

    env = installMiniProgramEnv({
      sdkVersion: '3.4.0',
      useSystemInfoFallback: true,
      getAppBaseInfoThrows: true,
    });
    const { serverTime } = await loadFreshMiniProgramModule();

    expect(serverTime.bindPages()).toBeUndefined();
    expect(warnings).toHaveLength(1);
    const message = warnings[0] ?? '';
    expect(message).toContain('@okkkde/use-server-time');
    expect(message).toContain('bindPages()');
    expect(message).toContain('3.4.0');
    expect(message).toContain('3.5.5');
    expect(message).toContain('behaviors: [serverTimeBehavior]');
    expect(env.showModalCallCount()).toBe(0);
    expect(env.showToastCallCount()).toBe(0);

    // 边界版本 3.5.4 仍走低版本降级提示，3.5.5 成功静默
    env.restore();
    env = installMiniProgramEnv({ sdkVersion: '3.5.4' });
    const mod354 = await loadFreshMiniProgramModule();
    expect(mod354.serverTime.bindPages()).toBeUndefined();
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain('3.5.4');
    expect(warnings[1]).toContain('behaviors: [serverTimeBehavior]');

    env.restore();
    env = installMiniProgramEnv({ sdkVersion: '3.5.5' });
    const mod355 = await loadFreshMiniProgramModule();
    const unbind355 = mod355.serverTime.bindPages();
    expect(typeof unbind355).toBe('function');
    expect(warnings).toHaveLength(2);
    unbind355?.();
  });

  it('缺少监听接口时：版本已知附实际版本，版本未知不猜测版本号；同模块按原因去重且不妨碍后续重试成功', async () => {
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((msg: unknown) => {
      warnings.push(String(msg));
    });

    // 1. 版本未知且缺接口
    env = installMiniProgramEnv({
      sdkVersion: undefined,
      missingListeners: ['onAppRoute', 'offAppRoute'],
    });
    const mod1 = await loadFreshMiniProgramModule();
    expect(mod1.serverTime.bindPages()).toBeUndefined();
    expect(mod1.serverTime.bindPages()).toBeUndefined(); // 同一原因去重
    expect(warnings).toHaveLength(1);
    const unknownMsg = warnings[0] ?? '';
    expect(unknownMsg).toContain('@okkkde/use-server-time');
    expect(unknownMsg).toContain('bindPages()');
    expect(unknownMsg).toContain('wx.onAppRoute');
    expect(unknownMsg).not.toMatch(/\d+\.\d+\.\d+/); // 未知时不猜测任何版本号

    // 2. 同一模块内遇到另一种原因（低版本）应再警告一次
    env.restore();
    env = installMiniProgramEnv({ sdkVersion: '2.9.2' });
    expect(mod1.serverTime.bindPages()).toBeUndefined();
    expect(mod1.serverTime.bindPages()).toBeUndefined(); // 低版本去重
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain('2.9.2');

    // 3. 同一模块内遇到第三种原因（注册异常）应再警告一次并回滚，且不得泄露异常中的业务敏感信息
    env.restore();
    env = installMiniProgramEnv({ sdkVersion: '3.5.5' });
    env.wx['onAppShow'] = () => {
      throw new Error('sensitive-user-token-999');
    };
    expect(mod1.serverTime.bindPages()).toBeUndefined();
    expect(mod1.serverTime.bindPages()).toBeUndefined(); // 注册异常去重
    expect(warnings).toHaveLength(3);
    expect(warnings[2]).toContain('3.5.5');
    expect(warnings[2]).not.toContain('sensitive-user-token-999');
    expect(env.getListenerCount('onBeforeAppRoute')).toBe(0);
    expect(env.getListenerCount('onAppRoute')).toBe(0);
    expect(env.getListenerCount('onBeforePageUnload')).toBe(0);
    expect(env.getListenerCount('onAppHide')).toBe(0);

    // 4. 条件满足后重试仍能成功，且不新增警告
    env.restore();
    env = installMiniProgramEnv({ sdkVersion: '3.5.5' });
    const unbind = mod1.serverTime.bindPages();
    expect(typeof unbind).toBe('function');
    expect(warnings).toHaveLength(3);
    unbind?.();

    // 5. 新模块实例下版本已知且缺接口：附实际版本号
    env.restore();
    env = installMiniProgramEnv({
      sdkVersion: '3.18.3',
      missingGetCurrentPages: true,
    });
    const mod2 = await loadFreshMiniProgramModule();
    expect(mod2.serverTime.bindPages()).toBeUndefined();
    expect(warnings).toHaveLength(4);
    expect(warnings[3]).toContain('3.18.3');
    expect(warnings[3]).toContain('getCurrentPages');
  });

  it('正常路径绝对静默：仅导入、只用 Behavior、只用 syncByWxRequest、只用 now() 或 bindPages() 成功均零警告', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    env = installMiniProgramEnv({ sdkVersion: '3.18.3' });

    const { serverTime, serverTimeBehavior } = await loadFreshMiniProgramModule();
    expect(warnSpy).not.toHaveBeenCalled();

    const page = env.createPage({ behaviors: [serverTimeBehavior] });
    page.triggerShow();
    expect(serverTime.now()).toBe(Date.UTC(2026, 0, 1, 0, 0, 0));

    const unbindReq = serverTime.syncByWxRequest();
    const unbindPages = serverTime.bindPages();
    expect(typeof unbindReq).toBe('function');
    expect(typeof unbindPages).toBe('function');
    expect(warnSpy).not.toHaveBeenCalled();

    unbindPages?.();
    unbindReq?.();
    page.triggerUnload();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('console 或 console.warn 缺失或抛错时仍正常回滚并返回 undefined', async () => {
    const savedConsoleDesc = Object.getOwnPropertyDescriptor(globalThis, 'console');
    try {
      // 1. console.warn 抛错
      env = installMiniProgramEnv({ sdkVersion: '3.5.5', throwOnRegister: 'onBeforePageUnload' });
      vi.spyOn(console, 'warn').mockImplementation(() => {
        throw new Error('console.warn broken');
      });

      const mod1 = await loadFreshMiniProgramModule();
      expect(() => mod1.serverTime.bindPages()).not.toThrow();
      expect(mod1.serverTime.bindPages()).toBeUndefined();
      expect(env.getListenerCount('onBeforeAppRoute')).toBe(0);
      expect(env.getListenerCount('onAppRoute')).toBe(0);

      // 2. console 整体缺失
      env.restore();
      env = installMiniProgramEnv({ sdkVersion: '2.9.1' });
      Object.defineProperty(globalThis, 'console', {
        value: undefined,
        writable: true,
        configurable: true,
      });

      const mod2 = await loadFreshMiniProgramModule();
      expect(mod2.serverTime.bindPages()).toBeUndefined();
    } finally {
      if (savedConsoleDesc !== undefined) {
        Object.defineProperty(globalThis, 'console', savedConsoleDesc);
      }
    }
  });
});
