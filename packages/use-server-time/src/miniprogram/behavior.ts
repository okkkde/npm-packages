import { isObjectRecord } from '../core/index.js';
import { readGlobalBehavior } from './host.js';
import type { MiniProgramPageManager } from './page-manager.js';
import type { MiniProgramBehavior, MiniProgramBehaviorDefinition } from './types.js';

export function createServerTimeBehaviorDefinition(pageManager: MiniProgramPageManager): MiniProgramBehaviorDefinition {
  return {
    pageLifetimes: {
      show(this: unknown): void {
        if (!isObjectRecord(this)) {
          return;
        }
        pageManager.activatePage(this, 'behavior');
      },
      hide(this: unknown): void {
        if (!isObjectRecord(this)) {
          return;
        }
        pageManager.deactivatePage(this, 'behavior');
      },
    },
    lifetimes: {
      detached(this: unknown): void {
        if (!isObjectRecord(this)) {
          return;
        }
        pageManager.disposePage(this);
      },
    },
  };
}

export function createServerTimeBehavior(pageManager: MiniProgramPageManager): MiniProgramBehavior {
  const globalBehavior = readGlobalBehavior();
  if (globalBehavior === undefined) {
    return '';
  }
  const definition = createServerTimeBehaviorDefinition(pageManager);
  try {
    return globalBehavior(definition);
  } catch {
    return '';
  }
}
