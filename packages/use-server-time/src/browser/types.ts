import type { ReferenceClock } from '../core/index.js';

export interface BrowserStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface BrowserDocumentLike {
  readonly visibilityState: string;
  readonly baseURI?: string;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface BrowserLocationLike {
  readonly href: string;
  readonly origin?: string;
}

export interface BrowserServiceWorkerContainerLike {
  readonly controller?: unknown;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface BrowserResourceEntryLike {
  readonly name: string;
  readonly entryType?: string;
  readonly initiatorType?: string;
  readonly deliveryType?: string;
  readonly startTime?: number;
  readonly fetchStart?: number;
  readonly responseStart?: number;
  readonly responseEnd?: number;
}

export interface BrowserPerformanceObserverListLike {
  getEntries(): readonly BrowserResourceEntryLike[];
}

export interface BrowserPerformanceObserverLike {
  observe(options: { type?: string; buffered?: boolean; entryTypes?: string[] }): void;
  disconnect(): void;
}

export interface BrowserPerformanceLike {
  now(): number;
  readonly timeOrigin?: number;
  readonly timing?: {
    readonly navigationStart?: number;
  };
  getEntriesByType?(type: string): readonly BrowserResourceEntryLike[];
}

export interface BrowserFetchInit {
  method?: string;
  cache?: 'default' | 'force-cache' | 'no-cache' | 'no-store' | 'only-if-cached' | 'reload';
  signal?: AbortSignal;
}

export interface BrowserFetchResponseLike {
  readonly url?: string;
  readonly status?: number;
  readonly type?: string;
  readonly redirected?: boolean;
  readonly headers: unknown;
}

export interface BrowserAbortControllerLike {
  readonly signal: AbortSignal;
  abort(): void;
}

export interface BrowserEnvironment {
  getDocument?: () => BrowserDocumentLike | undefined;
  getLocation?: () => BrowserLocationLike | undefined;
  getSessionStorage?: () => BrowserStorageLike | undefined;
  getPerformance?: () => BrowserPerformanceLike | undefined;
  getServiceWorker?: () => BrowserServiceWorkerContainerLike | undefined;
  createPerformanceObserver?: (
    callback: (list: BrowserPerformanceObserverListLike) => void,
  ) => BrowserPerformanceObserverLike | undefined;
  fetch?: (input: string, init?: BrowserFetchInit) => Promise<BrowserFetchResponseLike>;
  createAbortController?: () => BrowserAbortControllerLike | undefined;
  queueMicrotask?: (callback: () => void) => void;
  wallNow?: () => number;
  referenceClock?: ReferenceClock;
}

export interface BrowserPlatformController {
  acquire(): () => void;
  isActive(): boolean;
  getConsumerCount(): number;
}
