export type ServerTimeSnapshot = Readonly<{
  time: number;
  isRelativeAccurate: boolean;
}>;

export type ServerTimeListener = () => void;

export interface ServerTimeSyncOptions {
  readonly timestampHeader?: string;
  readonly getTimestampFromBody?: (data: unknown) => number | undefined;
}

export interface ServerTimeClock {
  now(): number;
  getSnapshot(): ServerTimeSnapshot;
  subscribe(listener: ServerTimeListener): () => void;
  syncByTimestamp(ms: number): boolean;
  syncByHeaders(headers: unknown): boolean;
}

export interface DisposableServerTimeClock extends ServerTimeClock {
  dispose(): void;
}

export interface MonotonicReading {
  origin: number;
  now: number;
}

export interface ReferenceClock {
  wallNow(): number;
  readMonotonic?(): MonotonicReading | undefined;
}

export interface TimerController {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface CoreClockOptions {
  referenceClock?: ReferenceClock;
  timers?: TimerController;
  tickIntervalMs?: number;
}

export type AutoSampleCandidate = Readonly<{ kind: 'timestamp' | 'date'; timestampMs: number }>;

export interface AutoSampleBinding {
  readonly identity: symbol;
}

export interface AutoSampleRequest {
  readonly identity: symbol;
}

export interface AutoSampleCommitOptions {
  /** 已经核实的来源。缺省时使用请求起点对应的来源。 */
  readonly source?: string | object;
  /** 仅用于可以可靠归属本次请求的接收时间。 */
  readonly sampleReferenceMs?: number;
  readonly restartTicker?: boolean;
  readonly canCommit?: () => boolean;
}

export interface AutoSampleObservation {
  readonly receivedAtMs: number;
  readonly referenceMs: number;
  readonly monotonicOrigin: number | undefined;
  commit(candidate: AutoSampleCandidate, options?: AutoSampleCommitOptions): boolean;
}

export interface LiveCalibrationEvent {
  calibrationSeq: number;
  /** 最近一次实时校准改变偏移时的采纳序号。同偏移的后续采纳沿用此值。 */
  offsetChangeSeq: number | undefined;
  offsetMs: number;
  previousOffsetMs: number | undefined;
  offsetChanged: boolean;
  serverTimeMs: number;
  referenceNowMs: number;
}

export type ParsedDateHeaderResult =
  | {
      ok: true;
      timestampMs: number;
      contentLength: number | undefined;
    }
  | {
      ok: false;
      reason:
        'invalid-headers' | 'read-error' | 'missing-date' | 'duplicate-date' | 'invalid-date' | 'payload-too-large';
    };

export interface CoreClockInternal {
  isDisposed(): boolean;
  hasLiveCalibration(): boolean;
  getOffset(): number | undefined;
  getCalibrationSeq(): number;
  getOffsetChangeSeq(): number | undefined;
  getLastLiveSampleReference(): number | undefined;
  getReferenceNow(): number | undefined;
  getMonotonicOrigin(): number | undefined;
  isMonotonicActive(): boolean;
  applyCachedOffset(offsetMs: number, canCommit?: () => boolean): boolean;
  createAutoSampleBinding(): AutoSampleBinding;
  releaseAutoSampleBinding(binding: AutoSampleBinding): void;
  beginAutoRequest(binding: AutoSampleBinding, source?: string | object): AutoSampleRequest | undefined;
  observeAutoSample(binding: AutoSampleBinding, request?: AutoSampleRequest): AutoSampleObservation | undefined;
  refreshNow(options?: { restartTicker?: boolean }): boolean;
  switchReferenceClock(nextClock: ReferenceClock): void;
  onLiveCalibrated(listener: (event: LiveCalibrationEvent) => void): () => void;
  registerDisposer(disposer: () => void): () => void;
  getSubscriberCount(): number;
  hasActiveTimer(): boolean;
}
