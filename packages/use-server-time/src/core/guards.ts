export const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;
export const MAX_RESPONSE_BYTES = 524_288;
export const DEFAULT_TICK_INTERVAL_MS = 1000;

export function isRecordLike(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidTimestampMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_TIMESTAMP_MS;
}

export function isValidIntegerTimestampMs(value: unknown): value is number {
  return isValidTimestampMs(value) && Number.isSafeInteger(value);
}

export function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
