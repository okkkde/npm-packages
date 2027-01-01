import { SAMPLE_WINDOW_MS } from './sampling.js';
import type { AutoSampleSource } from './sampling.js';
import type { AutoSampleBinding } from './types.js';

interface ProvisionalSource {
  readonly binding: AutoSampleBinding;
  readonly source: AutoSampleSource | undefined;
}

export type SampleQuality =
  | { readonly kind: 'explicit'; readonly expiresAt: number }
  | { readonly kind: 'bounded'; readonly expiresAt: number; readonly errorMs: number }
  | { readonly kind: 'phase'; readonly expiresAt: number; readonly window: symbol }
  | ({ readonly kind: 'provisional'; readonly expiresAt: number } & ProvisionalSource);

export function sampleIsAfter(referenceMs: number, sentAtMs: number | undefined, deadline: number): boolean {
  return referenceMs >= deadline && (sentAtMs === undefined || sentAtMs >= deadline);
}

export function activeSampleQuality(
  quality: SampleQuality | undefined,
  referenceMs: number,
  sentAtMs?: number,
): SampleQuality | undefined {
  return quality !== undefined && !sampleIsAfter(referenceMs, sentAtMs, quality.expiresAt) ? quality : undefined;
}

export function timestampQuality(
  active: SampleQuality | undefined,
  source: ProvisionalSource,
  offsetMs: number,
  previousOffsetMs: number | undefined,
  referenceMs: number,
  sentAtMs: number | undefined,
): SampleQuality | undefined {
  if (active?.kind === 'explicit') return undefined;
  if (sentAtMs !== undefined) {
    const errorMs = referenceMs - sentAtMs;
    if (active?.kind === 'bounded' && errorMs >= active.errorMs) return undefined;
    return { kind: 'bounded', errorMs, expiresAt: referenceMs + SAMPLE_WINDOW_MS };
  }
  if (active === undefined) {
    return { kind: 'provisional', ...source, expiresAt: referenceMs + SAMPLE_WINDOW_MS };
  }
  if (
    active.kind === 'provisional' &&
    source.source !== undefined &&
    active.binding === source.binding &&
    active.source === source.source &&
    previousOffsetMs !== undefined &&
    offsetMs > previousOffsetMs
  ) {
    return active;
  }
  return undefined;
}

export function canStoreDate(active: SampleQuality | undefined, bounded: boolean): boolean {
  return active?.kind !== 'explicit' && (active?.kind !== 'bounded' || bounded);
}

export function canUseDate(active: SampleQuality | undefined, narrowed: SampleQuality | undefined): boolean {
  switch (active?.kind) {
    case undefined:
      return true;
    case 'bounded':
      return narrowed?.kind === 'bounded' && narrowed.errorMs < active.errorMs;
    case 'phase':
      return narrowed?.kind === 'bounded' || (narrowed?.kind === 'phase' && narrowed.window === active.window);
    case 'provisional':
      return narrowed !== undefined;
    case 'explicit':
      return false;
  }
}
