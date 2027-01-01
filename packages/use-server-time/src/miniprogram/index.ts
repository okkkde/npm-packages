import { bindCoreClockInternal, createCoreClockBundle } from '../core/index.js';
import { createServerTimeBehavior } from './behavior.js';
import { createGlobalPageBinder } from './bind-pages.js';
import { createMiniProgramPageManager } from './page-manager.js';
import { createWxRequestSyncer } from './sync-by-wx-request.js';
import type { MiniProgramBehavior, MiniProgramServerTimeClock } from './types.js';

const defaultBundle = createCoreClockBundle();
const defaultPageManager = createMiniProgramPageManager(defaultBundle.publicClock, defaultBundle.internal);

export const serverTime: MiniProgramServerTimeClock = {
  now: defaultBundle.publicClock.now,
  getSnapshot: defaultBundle.publicClock.getSnapshot,
  subscribe: defaultBundle.publicClock.subscribe,
  syncByTimestamp: defaultBundle.publicClock.syncByTimestamp,
  syncByHeaders: defaultBundle.publicClock.syncByHeaders,
  syncByWxRequest: createWxRequestSyncer(defaultBundle.internal),
  bindPages: createGlobalPageBinder(defaultPageManager),
};

bindCoreClockInternal(serverTime, defaultBundle.internal);

export const serverTimeBehavior: MiniProgramBehavior = createServerTimeBehavior(defaultPageManager);

export type { ServerTimeClock, ServerTimeListener, ServerTimeSnapshot, ServerTimeSyncOptions } from '../core/index.js';
export type { MiniProgramBehavior, MiniProgramServerTimeClock } from './types.js';
