import { isObjectRecord } from './guards.js';

const INVALID_HEADER_NAME_RE = /[^!#$%&'*+.^_`|~0-9A-Za-z-]/;

export interface NormalizedServerTimeSyncOptions {
  readonly timestampHeader?: string;
  readonly getTimestampFromBody?: (data: unknown) => unknown;
}

const EMPTY_OPTIONS: NormalizedServerTimeSyncOptions = Object.freeze({});

function isBodySelector(value: unknown): value is (data: unknown) => unknown {
  return typeof value === 'function';
}

function normalizeTimestampHeader(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0 || INVALID_HEADER_NAME_RE.test(value)) {
    throw new TypeError('timestampHeader must be a nonempty HTTP field name');
  }
  const name = value.toLowerCase();
  if (name === 'date' || name === 'age' || name === 'content-length') {
    throw new TypeError('timestampHeader must not use a reserved HTTP field name');
  }
  return name;
}

export function normalizeServerTimeSyncOptions(options?: unknown): NormalizedServerTimeSyncOptions {
  if (options === undefined) {
    return EMPTY_OPTIONS;
  }
  if (!isObjectRecord(options)) {
    throw new TypeError('Server time sync options must be an object');
  }

  let rawHeader: unknown;
  let getTimestampFromBody: unknown;
  try {
    rawHeader = options.timestampHeader;
    getTimestampFromBody = options.getTimestampFromBody;
  } catch {
    throw new TypeError('Cannot read server time sync options');
  }

  const timestampHeader = normalizeTimestampHeader(rawHeader);
  if (getTimestampFromBody !== undefined && !isBodySelector(getTimestampFromBody)) {
    throw new TypeError('getTimestampFromBody must be a function');
  }
  if (timestampHeader === undefined && getTimestampFromBody === undefined) {
    return EMPTY_OPTIONS;
  }
  return Object.freeze({ timestampHeader, getTimestampFromBody });
}

export function equalServerTimeSyncOptions(
  left: NormalizedServerTimeSyncOptions,
  right: NormalizedServerTimeSyncOptions,
): boolean {
  return left.timestampHeader === right.timestampHeader && left.getTimestampFromBody === right.getTimestampFromBody;
}
