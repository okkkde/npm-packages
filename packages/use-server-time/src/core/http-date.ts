import { isObjectRecord, isValidTimestampMs, MAX_RESPONSE_BYTES } from './guards.js';
import type { ParsedDateHeaderResult } from './types.js';

const MONTHS: ReadonlyMap<string, number> = new Map<string, number>([
  ['Jan', 0],
  ['Feb', 1],
  ['Mar', 2],
  ['Apr', 3],
  ['May', 4],
  ['Jun', 5],
  ['Jul', 6],
  ['Aug', 7],
  ['Sep', 8],
  ['Oct', 9],
  ['Nov', 10],
  ['Dec', 11],
]);

// RFC 9110 Section 5.6.7: IMF-fixdate
const IMF_FIXDATE_RE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

// RFC 9110 Section 5.6.7: rfc850-date
const RFC850_DATE_RE =
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

// RFC 9110 Section 5.6.7: asctime-date
const ASCTIME_DATE_RE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

const OWS_EDGE_RE = /^[ \t]+|[ \t]+$/g;
const NON_NEGATIVE_INT_RE = /^\d+$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function getDaysInMonth(year: number, monthIndex: number): number {
  switch (monthIndex) {
    case 1:
      return isLeapYear(year) ? 29 : 28;
    case 3:
    case 5:
    case 8:
    case 10:
      return 30;
    default:
      return 31;
  }
}

function buildValidatedUtcTimestamp(
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | undefined {
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return undefined;
  }
  const maxDay = getDaysInMonth(year, monthIndex);
  if (day < 1 || day > maxDay) {
    return undefined;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  date.setUTCHours(hour, minute, second, 0);
  const timestamp = date.getTime();
  return isValidTimestampMs(timestamp) ? timestamp : undefined;
}

function compareDatePartsToUtcInstant(
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  rxDate: Date,
): number {
  const rxParts: readonly number[] = [
    rxDate.getUTCMonth(),
    rxDate.getUTCDate(),
    rxDate.getUTCHours(),
    rxDate.getUTCMinutes(),
    rxDate.getUTCSeconds(),
    rxDate.getUTCMilliseconds(),
  ];
  const candidateParts: readonly number[] = [monthIndex, day, hour, minute, second, 0];
  for (let i = 0; i < candidateParts.length; i += 1) {
    const lhs = candidateParts[i];
    const rhs = rxParts[i];
    if (lhs === undefined || rhs === undefined) {
      return 0;
    }
    if (lhs !== rhs) {
      return lhs < rhs ? -1 : 1;
    }
  }
  return 0;
}

function resolveTwoDigitYear(
  twoDigitYear: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  receivedAtMs: number,
): number | undefined {
  if (!Number.isFinite(receivedAtMs)) {
    return undefined;
  }
  const rxDate = new Date(receivedAtMs);
  if (Number.isNaN(rxDate.getTime())) {
    return undefined;
  }
  const limitYear = rxDate.getUTCFullYear() + 50;
  const limitCentury = Math.floor(limitYear / 100) * 100;
  let candidateYear = limitCentury + twoDigitYear;
  if (candidateYear > limitYear) {
    candidateYear -= 100;
  } else if (
    candidateYear === limitYear &&
    compareDatePartsToUtcInstant(monthIndex, day, hour, minute, second, rxDate) > 0
  ) {
    candidateYear -= 100;
  }
  return candidateYear;
}

export function parseHttpDate(dateHeader: unknown, receivedAtMs: number = Date.now()): number | undefined {
  if (typeof dateHeader !== 'string') {
    return undefined;
  }
  const normalized = dateHeader.replace(OWS_EDGE_RE, '');
  if (normalized.length === 0) {
    return undefined;
  }

  const imfMatch = IMF_FIXDATE_RE.exec(normalized);
  if (imfMatch !== null) {
    const dayStr = imfMatch[2];
    const monthStr = imfMatch[3];
    const yearStr = imfMatch[4];
    const hourStr = imfMatch[5];
    const minuteStr = imfMatch[6];
    const secondStr = imfMatch[7];
    if (
      dayStr === undefined ||
      monthStr === undefined ||
      yearStr === undefined ||
      hourStr === undefined ||
      minuteStr === undefined ||
      secondStr === undefined
    ) {
      return undefined;
    }
    const monthIndex = MONTHS.get(monthStr);
    if (monthIndex === undefined) {
      return undefined;
    }
    return buildValidatedUtcTimestamp(
      Number(yearStr),
      monthIndex,
      Number(dayStr),
      Number(hourStr),
      Number(minuteStr),
      Number(secondStr),
    );
  }

  const rfc850Match = RFC850_DATE_RE.exec(normalized);
  if (rfc850Match !== null) {
    const dayStr = rfc850Match[2];
    const monthStr = rfc850Match[3];
    const yearStr = rfc850Match[4];
    const hourStr = rfc850Match[5];
    const minuteStr = rfc850Match[6];
    const secondStr = rfc850Match[7];
    if (
      dayStr === undefined ||
      monthStr === undefined ||
      yearStr === undefined ||
      hourStr === undefined ||
      minuteStr === undefined ||
      secondStr === undefined
    ) {
      return undefined;
    }
    const monthIndex = MONTHS.get(monthStr);
    if (monthIndex === undefined) {
      return undefined;
    }
    const day = Number(dayStr);
    const hour = Number(hourStr);
    const minute = Number(minuteStr);
    const second = Number(secondStr);
    const resolvedYear = resolveTwoDigitYear(Number(yearStr), monthIndex, day, hour, minute, second, receivedAtMs);
    if (resolvedYear === undefined) {
      return undefined;
    }
    return buildValidatedUtcTimestamp(resolvedYear, monthIndex, day, hour, minute, second);
  }

  const asctimeMatch = ASCTIME_DATE_RE.exec(normalized);
  if (asctimeMatch !== null) {
    const monthStr = asctimeMatch[2];
    const dayStr = asctimeMatch[3];
    const hourStr = asctimeMatch[4];
    const minuteStr = asctimeMatch[5];
    const secondStr = asctimeMatch[6];
    const yearStr = asctimeMatch[7];
    if (
      monthStr === undefined ||
      dayStr === undefined ||
      hourStr === undefined ||
      minuteStr === undefined ||
      secondStr === undefined ||
      yearStr === undefined
    ) {
      return undefined;
    }
    const monthIndex = MONTHS.get(monthStr);
    if (monthIndex === undefined) {
      return undefined;
    }
    return buildValidatedUtcTimestamp(
      Number(yearStr),
      monthIndex,
      Number(dayStr.trim()),
      Number(hourStr),
      Number(minuteStr),
      Number(secondStr),
    );
  }

  return undefined;
}

function parseContentLengthItem(raw: unknown): { maxBytes: number | undefined; exceedsLimit: boolean } {
  if (raw === undefined || raw === null) {
    return { maxBytes: undefined, exceedsLimit: false };
  }
  if (typeof raw === 'number') {
    if (Number.isNaN(raw) || raw < 0) {
      return { maxBytes: undefined, exceedsLimit: false };
    }
    if (!Number.isFinite(raw) || raw > MAX_RESPONSE_BYTES) {
      return { maxBytes: raw, exceedsLimit: true };
    }
    return { maxBytes: raw, exceedsLimit: false };
  }
  if (typeof raw === 'string') {
    const segments = raw.split(',');
    let maxBytes: number | undefined = undefined;
    for (const segment of segments) {
      const cleaned = segment.replace(OWS_EDGE_RE, '');
      if (cleaned.length === 0) {
        continue;
      }
      if (!NON_NEGATIVE_INT_RE.test(cleaned)) {
        continue;
      }
      const parsed = Number(cleaned);
      if (maxBytes === undefined || parsed > maxBytes) {
        maxBytes = parsed;
      }
      if (!Number.isFinite(parsed) || parsed > MAX_RESPONSE_BYTES) {
        return { maxBytes: parsed, exceedsLimit: true };
      }
    }
    return { maxBytes, exceedsLimit: false };
  }
  return { maxBytes: undefined, exceedsLimit: false };
}

type ContentLengthInspection =
  { ok: true; contentLength: number | undefined } | { ok: false; reason: 'invalid-headers' | 'payload-too-large' };

function inspectContentLengthValues(values: readonly unknown[]): ContentLengthInspection {
  // 不递归展开数组或访问不可信的元素，包括循环数组。
  if (values.some(Array.isArray)) {
    return { ok: false, reason: 'invalid-headers' };
  }

  let contentLength: number | undefined = undefined;
  for (const value of values) {
    const parsed = parseContentLengthItem(value);
    if (parsed.maxBytes !== undefined && (contentLength === undefined || parsed.maxBytes > contentLength)) {
      contentLength = parsed.maxBytes;
    }
    if (parsed.exceedsLimit) {
      return { ok: false, reason: 'payload-too-large' };
    }
  }
  return { ok: true, contentLength };
}

type ReadHeaderValue = () => unknown;

interface HeaderFields {
  own: ReadonlyMap<string, readonly ReadHeaderValue[]>;
  get?: (name: string) => unknown;
}

function isHeaderGetter(value: unknown): value is (name: string) => unknown {
  return typeof value === 'function';
}

function indexHeaderFields(headers: Record<string, unknown>, names: readonly string[]): HeaderFields {
  const own = new Map<string, ReadHeaderValue[]>();
  function addField(key: string, read: ReadHeaderValue): void {
    const name = key.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    if (!names.includes(name)) {
      return;
    }
    const matches = own.get(name);
    if (matches === undefined) {
      own.set(name, [read]);
    } else {
      matches.push(read);
    }
  }

  if (headers instanceof Map) {
    const entries: Iterable<readonly [unknown, unknown]> = headers.entries();
    for (const [key, value] of entries) {
      if (typeof key === 'string') {
        addField(key, () => value);
      }
    }
    return { own };
  }

  const get = headers.get;
  for (const key of Object.keys(headers)) {
    addField(key, () => headers[key]);
  }
  return isHeaderGetter(get) ? { own, get: (name) => Reflect.apply(get, headers, [name]) } : { own };
}

function readViaGetter(fields: HeaderFields, name: string, alternateName = name): unknown {
  const value = fields.get?.(name);
  return value ?? (name === alternateName ? undefined : fields.get?.(alternateName));
}

function readContentLengthValues(fields: HeaderFields): unknown[] {
  const values: unknown[] = [];
  const viaGetter = readViaGetter(fields, 'content-length', 'Content-Length');
  if (viaGetter !== undefined && viaGetter !== null) {
    values.push(viaGetter);
  }
  for (const read of fields.own.get('content-length') ?? []) {
    values.push(read());
  }
  return values;
}

type AutomaticHeaderReader = (name: string, alternateName?: string) => unknown;

export function inspectAutomaticHeaders(headers: unknown, timestampHeader?: string): AutomaticHeaderReader | undefined {
  if (headers === undefined || headers === null) {
    return () => undefined;
  }
  if (!isObjectRecord(headers)) {
    return undefined;
  }

  const names = ['age', 'content-length', 'date'];
  if (timestampHeader !== undefined) {
    names.push(timestampHeader);
  }
  const fields = indexHeaderFields(headers, names);
  if (fields.own.has('age') || readViaGetter(fields, 'age', 'Age') != null) {
    return undefined;
  }
  if (!inspectContentLengthValues(readContentLengthValues(fields)).ok) {
    return undefined;
  }

  return (name, alternateName) => {
    const matches = fields.own.get(name);
    if (matches !== undefined && matches.length > 1) {
      return undefined;
    }
    try {
      return readViaGetter(fields, name, alternateName) ?? matches?.[0]?.();
    } catch {
      return undefined;
    }
  };
}

export function extractDateHeader(headers: unknown, receivedAtMs: number = Date.now()): ParsedDateHeaderResult {
  try {
    // 对已撤销的代理，连 Array.isArray 也可能抛错。
    if (!isObjectRecord(headers)) {
      return { ok: false, reason: 'invalid-headers' };
    }

    const fields = indexHeaderFields(headers, ['date', 'content-length']);
    const dates = fields.own.get('date') ?? [];
    if (dates.length > 1) {
      return { ok: false, reason: 'duplicate-date' };
    }
    const rawDate = fields.get === undefined ? dates[0]?.() : readViaGetter(fields, 'date', 'Date');
    const dateMissing = fields.get === undefined ? dates.length === 0 : rawDate === undefined || rawDate === null;
    if (dateMissing) {
      return { ok: false, reason: 'missing-date' };
    }
    const rawContentLengths = readContentLengthValues(fields);
    if (typeof rawDate !== 'string') {
      return { ok: false, reason: 'invalid-date' };
    }
    const lengthCheck = inspectContentLengthValues(rawContentLengths);
    if (!lengthCheck.ok) {
      return lengthCheck;
    }

    const timestampMs = parseHttpDate(rawDate, receivedAtMs);
    if (timestampMs === undefined) {
      return { ok: false, reason: 'invalid-date' };
    }

    return {
      ok: true,
      timestampMs,
      contentLength: lengthCheck.contentLength,
    };
  } catch {
    return { ok: false, reason: 'read-error' };
  }
}
