import type { AutoSampleBinding } from './types.js';

export const SAMPLE_WINDOW_MS = 30_000;
export const MAX_AUTO_DELAY_MS = 1000;
const DATE_PRECISION_MS = 1000;
const MAX_WINDOWS = 8;

export type AutoSampleSource = string | object;

export interface DateWindow {
  readonly firstReferenceMs: number;
  readonly lastReferenceMs: number;
  readonly lastDateMs: number;
  readonly hasCrossedSecond: boolean;
  readonly lower: number;
  readonly upper: number;
  readonly offsetMs: number;
  readonly narrowed: boolean;
}

export function extendDateWindow(
  previous: DateWindow | undefined,
  dateMs: number,
  referenceMs: number,
  sentAtMs: number | undefined,
): DateWindow | undefined {
  const lower = dateMs - referenceMs;
  const upper = dateMs - (sentAtMs ?? referenceMs) + DATE_PRECISION_MS;
  if (lower >= upper) return undefined;
  if (previous === undefined) {
    return {
      firstReferenceMs: referenceMs,
      lastReferenceMs: referenceMs,
      lastDateMs: dateMs,
      hasCrossedSecond: false,
      lower,
      upper,
      offsetMs: lower,
      narrowed: false,
    };
  }
  if (referenceMs <= previous.lastReferenceMs || dateMs < previous.lastDateMs) return undefined;

  const nextLower = Math.max(lower, previous.lower);
  const nextUpper = Math.min(upper, previous.upper);
  if (nextLower >= nextUpper) return undefined;
  const width = nextUpper - nextLower;
  const middle = nextLower + width / 2;
  const midpoint = middle < nextUpper ? middle : nextLower;
  const hasCrossedSecond = previous.hasCrossedSecond || dateMs !== previous.lastDateMs;
  const narrowed =
    hasCrossedSecond && width < DATE_PRECISION_MS && (nextLower > previous.lower || nextUpper < previous.upper);
  let offsetMs = Math.max(previous.offsetMs, nextLower);
  if (narrowed || offsetMs >= nextUpper) offsetMs = midpoint;
  return {
    firstReferenceMs: previous.firstReferenceMs,
    lastReferenceMs: referenceMs,
    lastDateMs: dateMs,
    hasCrossedSecond,
    lower: nextLower,
    upper: nextUpper,
    offsetMs,
    narrowed,
  };
}

export interface DateWindowRecord {
  readonly binding: AutoSampleBinding;
  readonly source: AutoSampleSource;
  readonly bounded: boolean;
  readonly identity: symbol;
  readonly window: DateWindow;
}

export class DateSampleWindows {
  private records: DateWindowRecord[] = [];

  find(binding: AutoSampleBinding, source: AutoSampleSource, bounded: boolean): DateWindowRecord | undefined {
    return this.records.find(
      (entry) => entry.binding === binding && entry.source === source && entry.bounded === bounded,
    );
  }

  has(identity: symbol): boolean {
    return this.records.some((record) => record.identity === identity);
  }

  store(record: DateWindowRecord, referenceMs: number): void {
    this.records = this.records.filter(
      (entry) =>
        !(entry.binding === record.binding && entry.source === record.source && entry.bounded === record.bounded) &&
        entry.window.firstReferenceMs + SAMPLE_WINDOW_MS > referenceMs,
    );
    if (this.records.length >= MAX_WINDOWS) this.records.shift();
    this.records.push(record);
  }

  release(binding: AutoSampleBinding): boolean {
    const retained = this.records.filter((record) => record.binding !== binding);
    if (retained.length === this.records.length) return false;
    this.records = retained;
    return true;
  }

  discardBefore(referenceMs: number): void {
    this.records = this.records.filter((record) => record.window.firstReferenceMs >= referenceMs);
  }

  clear(): void {
    this.records.length = 0;
  }
}
