import type { DisposableServerTimeClock, ServerTimeClock, ServerTimeSyncOptions } from '../core/index.js';

export interface AxiosResponseInterceptorManagerLike {
  use(fulfilled: <R>(response: R) => R): number;
  eject(id: number): void;
}

export interface AxiosLike {
  interceptors: {
    response: AxiosResponseInterceptorManagerLike;
  };
}

export interface WebServerTimeClock extends ServerTimeClock {
  syncByAxios(client: AxiosLike, options?: ServerTimeSyncOptions): () => void;
}

export interface DisposableWebServerTimeClock extends WebServerTimeClock, DisposableServerTimeClock {}
