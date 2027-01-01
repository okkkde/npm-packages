import { createWebClockBundle, syncClockByAxiosResponse } from '../axios/index.js';
import type { AxiosLike, AxiosResponseInterceptorManagerLike, WebServerTimeClock } from '../axios/index.js';
import { createBrowserPlatformController, isBrowserRuntime } from '../browser/index.js';
import type { BrowserPlatformController } from '../browser/index.js';
import type { ServerTimeClock, ServerTimeListener, ServerTimeSnapshot } from '../core/index.js';

const defaultBundle = createWebClockBundle();

export const serverTime: WebServerTimeClock = defaultBundle.publicClock;

export const defaultBrowserPlatform: BrowserPlatformController = createBrowserPlatformController(serverTime);

export function syncByAxiosResponse(response: unknown): void {
  syncClockByAxiosResponse(serverTime, response);
}

export { isBrowserRuntime };

export type {
  AxiosLike,
  AxiosResponseInterceptorManagerLike,
  ServerTimeClock,
  ServerTimeListener,
  ServerTimeSnapshot,
  WebServerTimeClock,
};
