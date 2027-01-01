import type { ServerTimeClock, ServerTimeSyncOptions } from '../core/index.js';

export type MiniProgramBehavior = string;

export interface MiniProgramServerTimeClock extends ServerTimeClock {
  syncByWxRequest(options?: ServerTimeSyncOptions): (() => void) | undefined;
  bindPages(): (() => void) | undefined;
}

export interface MiniProgramBehaviorDefinition {
  pageLifetimes: {
    show(this: unknown): void;
    hide(this: unknown): void;
  };
  lifetimes: {
    detached(this: unknown): void;
  };
}

export type PageActivationSource = 'behavior' | 'global';

export type BindPagesWarnReason = 'low-sdk-version' | 'missing-listener-api' | 'register-error';

export interface ParsedSdkVersion {
  major: number;
  minor: number;
  patch: number;
}
