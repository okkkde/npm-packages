import { vi } from 'vitest';

export function bindJsdomStorage(): void {
  const dom: unknown = Reflect.get(globalThis, 'jsdom');
  if (typeof dom !== 'object' || dom === null || !('window' in dom)) {
    throw new Error('缺少 Vitest JSDOM 环境');
  }
  const browser = dom.window;
  if (
    typeof browser !== 'object' ||
    browser === null ||
    !('Storage' in browser) ||
    typeof browser.Storage !== 'function' ||
    !('sessionStorage' in browser) ||
    !('localStorage' in browser) ||
    !(browser.sessionStorage instanceof browser.Storage) ||
    !(browser.localStorage instanceof browser.Storage)
  ) {
    throw new Error('缺少 JSDOM 存储对象');
  }
  const { Storage, sessionStorage, localStorage } = browser;
  vi.stubGlobal('Storage', Storage);
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  // 保留会话存储 getter 供持久化重入测试监听，原描述符由 unstubAllGlobals 还原。
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    enumerable: true,
    get: () => sessionStorage,
  });
}
