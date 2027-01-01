import { isValidIntegerTimestampMs } from './guards.js';
import { inspectAutomaticHeaders, parseHttpDate } from './http-date.js';
import type { NormalizedServerTimeSyncOptions } from './sync-options.js';
import type { AutoSampleCandidate } from './types.js';

const OWS_EDGE_RE = /^[ \t]+|[ \t]+$/g;
const NON_DIGIT_RE = /[^0-9]/;

interface AutomaticResponseInput {
  readHeaders: () => unknown;
  receivedAtMs: number;
  options?: NormalizedServerTimeSyncOptions;
  readBody?: () => unknown;
  knownCached?: boolean;
}

type AutomaticResponseChoice = AutoSampleCandidate | { kind: 'unusable' } | { kind: 'rejected' };

function parseTimestampHeader(raw: unknown): number | undefined {
  if (typeof raw === 'string') {
    const value = raw.replace(OWS_EDGE_RE, '');
    raw = value.length > 0 && !NON_DIGIT_RE.test(value) ? Number(value) : undefined;
  }
  return isValidIntegerTimestampMs(raw) ? raw : undefined;
}

function selectFromBody(select: (data: unknown) => unknown, readBody: () => unknown): number | undefined {
  try {
    const value = select(readBody());
    return isValidIntegerTimestampMs(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function selectAutomaticResponseCandidate({
  readHeaders,
  receivedAtMs,
  options,
  readBody,
  knownCached,
}: AutomaticResponseInput): AutomaticResponseChoice {
  if (knownCached === true) {
    return { kind: 'rejected' };
  }

  const timestampHeader = options?.timestampHeader;
  let readHeader: ReturnType<typeof inspectAutomaticHeaders>;
  try {
    readHeader = inspectAutomaticHeaders(readHeaders(), timestampHeader);
  } catch {
    return { kind: 'rejected' };
  }
  if (readHeader === undefined) {
    return { kind: 'rejected' };
  }

  if (timestampHeader !== undefined) {
    const timestampMs = parseTimestampHeader(readHeader(timestampHeader));
    if (timestampMs !== undefined) {
      return { kind: 'timestamp', timestampMs };
    }
  }
  const select = options?.getTimestampFromBody;
  if (select !== undefined && readBody !== undefined) {
    const timestampMs = selectFromBody(select, readBody);
    if (timestampMs !== undefined) {
      return { kind: 'timestamp', timestampMs };
    }
  }
  const timestampMs = parseHttpDate(readHeader('date', 'Date'), receivedAtMs);
  return timestampMs === undefined ? { kind: 'unusable' } : { kind: 'date', timestampMs };
}
