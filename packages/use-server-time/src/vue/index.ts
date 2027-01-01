export { serverTime, syncByAxiosResponse } from '../web/shared.js';
export type {
  AxiosLike,
  AxiosResponseInterceptorManagerLike,
  ServerTimeClock,
  ServerTimeListener,
  ServerTimeSnapshot,
  WebServerTimeClock,
} from '../web/shared.js';
export { useServerTime } from './use-server-time.js';
export type { UseServerTimeReturn } from './use-server-time.js';
