export { bindCoreClockInternal, createCoreClockBundle, createCoreServerTime, getCoreClockInternal } from './clock.js';
export type { CoreClockBundle } from './clock.js';
export {
  DEFAULT_TICK_INTERVAL_MS,
  isObjectRecord,
  isRecordLike,
  isSafeNonNegativeInteger,
  isValidTimestampMs,
  MAX_RESPONSE_BYTES,
  MAX_TIMESTAMP_MS,
} from './guards.js';
export { extractDateHeader, parseHttpDate } from './http-date.js';
export { normalizeHttpOrigin } from './source.js';
export type {
  AutoSampleBinding,
  AutoSampleCandidate,
  AutoSampleCommitOptions,
  AutoSampleObservation,
  AutoSampleRequest,
  CoreClockInternal,
  CoreClockOptions,
  DisposableServerTimeClock,
  LiveCalibrationEvent,
  MonotonicReading,
  ParsedDateHeaderResult,
  ReferenceClock,
  ServerTimeClock,
  ServerTimeListener,
  ServerTimeSnapshot,
  ServerTimeSyncOptions,
  TimerController,
} from './types.js';
