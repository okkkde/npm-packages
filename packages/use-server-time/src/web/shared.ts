import { createWebClockBundle } from '../axios/index.js';
import type { AxiosLike, AxiosResponseInterceptorManagerLike, WebServerTimeClock } from '../axios/index.js';
import { createBrowserPlatformController, isBrowserRuntime } from '../browser/index.js';
import type { BrowserPlatformController } from '../browser/index.js';
import type { ServerTimeClock, ServerTimeListener, ServerTimeSnapshot, ServerTimeSyncOptions } from '../core/index.js';

const defaultBundle = createWebClockBundle();

export const serverTime: WebServerTimeClock = defaultBundle.publicClock;

export const defaultBrowserPlatform: BrowserPlatformController = createBrowserPlatformController(serverTime);

export { isBrowserRuntime };

export type {
  AxiosLike,
  AxiosResponseInterceptorManagerLike,
  ServerTimeClock,
  ServerTimeListener,
  ServerTimeSnapshot,
  ServerTimeSyncOptions,
  WebServerTimeClock,
};
