import type { BrowserStorageLike } from './types.js';

export const SESSION_OFFSET_KEY = 'useServerTime.clockOffset';

const STRICT_DECIMAL_PATTERN = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseSessionClockOffset(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.length === 0) {
    return undefined;
  }
  if (!STRICT_DECIMAL_PATTERN.test(raw)) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }
  return parsed === 0 ? 0 : parsed;
}

export function readSessionClockOffset(getStorage: () => BrowserStorageLike | undefined): number | undefined {
  try {
    const storage = getStorage();
    if (storage === undefined) {
      return undefined;
    }
    const raw = storage.getItem(SESSION_OFFSET_KEY);
    return parseSessionClockOffset(raw);
  } catch {
    return undefined;
  }
}

export function writeSessionClockOffset(
  getStorage: () => BrowserStorageLike | undefined,
  offsetMs: number,
  canCommit?: () => boolean,
): boolean {
  if (typeof offsetMs !== 'number' || !Number.isFinite(offsetMs)) {
    return false;
  }
  const value = String(offsetMs === 0 ? 0 : offsetMs);
  try {
    const storage = getStorage();
    if (storage === undefined || canCommit?.() === false) {
      return false;
    }
    const setItem = storage.setItem;
    if (canCommit?.() === false) return false;
    Reflect.apply(setItem, storage, [SESSION_OFFSET_KEY, value]);
    return true;
  } catch {
    return false;
  }
}

interface OffsetWrite {
  changeSeq: number;
  offsetMs: number;
  isCurrent: () => boolean;
}

// 仅处理嵌套校准产生的新变化。若宿主每次写入都触发新变化，限制同步工作量，不自排重试。
const MAX_WRITES_PER_TURN = 8;

export function createSessionOffsetWriter(getStorage: () => BrowserStorageLike | undefined) {
  let pending: OffsetWrite | undefined;
  let lastAttempt = 0;

  return (write: OffsetWrite): void => {
    if (write.changeSeq <= lastAttempt || !write.isCurrent()) return;
    const writing = pending !== undefined;
    pending = write;
    if (writing) return;

    try {
      for (let count = 0; count < MAX_WRITES_PER_TURN; count += 1) {
        const { changeSeq, offsetMs } = pending;
        // 同一变化的后续采纳只替换校验身份。不同变化必须等到当前宿主调用返回后再写。
        const canCommit = (): boolean => pending?.changeSeq === changeSeq && pending.isCurrent();
        if (!canCommit()) return;
        writeSessionClockOffset(getStorage, offsetMs, canCommit);
        lastAttempt = changeSeq;
        if (pending.changeSeq === changeSeq) return;
      }
    } finally {
      pending = undefined;
    }
  };
}
