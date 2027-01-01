import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCoreClockBundle,
  extractDateHeader,
  MAX_RESPONSE_BYTES,
  MAX_TIMESTAMP_MS,
  parseHttpDate,
} from '../../../packages/use-server-time/src/core/index.js';
import type { ReferenceClock } from '../../../packages/use-server-time/src/core/index.js';

function createFixedClock(wallMs: number): ReferenceClock {
  return {
    wallNow: () => wallMs,
    readMonotonic: () => ({ origin: wallMs, now: 0 }),
  };
}

describe('毫秒时间戳与 RFC 9110 HTTP Date 严格校时（2.2）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('syncByTimestamp 严格校验 (0, 8640000000000000] 上下界与零偏移，校准前后分别断言状态', () => {
    const baseMs = Date.parse('2026-06-15T12:00:00.000Z');
    const { publicClock, internal } = createCoreClockBundle({
      referenceClock: createFixedClock(baseMs),
    });

    // 校准前状态
    expect(publicClock.getSnapshot()).toEqual({ time: baseMs, isRelativeAccurate: false });
    expect(internal.getOffset()).toBeUndefined();

    // 非法输入全部拒绝且不改变状态
    const invalidValues = [
      0,
      -1,
      -1_700_000_000_000,
      MAX_TIMESTAMP_MS + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    for (const bad of invalidValues) {
      expect(publicClock.syncByTimestamp(bad)).toBe(false);
      expect(publicClock.getSnapshot().isRelativeAccurate).toBe(false);
      expect(internal.getOffset()).toBeUndefined();
    }

    // 零偏移校准：返回 true，offset === 0，isRelativeAccurate 变为 true
    const beforeZeroSnap = publicClock.getSnapshot();
    expect(publicClock.syncByTimestamp(baseMs)).toBe(true);
    const afterZeroSnap = publicClock.getSnapshot();
    expect(afterZeroSnap).not.toBe(beforeZeroSnap);
    expect(afterZeroSnap).toEqual({ time: baseMs, isRelativeAccurate: true });
    expect(internal.getOffset()).toBe(0);

    // 最小正有效值 1 与最大边界 8640000000000000 均合法
    expect(publicClock.syncByTimestamp(1)).toBe(true);
    expect(publicClock.getSnapshot()).toEqual({ time: 1, isRelativeAccurate: true });

    expect(publicClock.syncByTimestamp(MAX_TIMESTAMP_MS)).toBe(true);
    expect(publicClock.getSnapshot()).toEqual({ time: MAX_TIMESTAMP_MS, isRelativeAccurate: true });
  });

  it('显式解析 RFC 9110 三种 HTTP-date 格式与 OWS 边缘空白', () => {
    const rxMs = Date.parse('2026-06-15T12:00:00.000Z');

    // 1. IMF-fixdate
    expect(parseHttpDate('Sun, 06 Nov 1994 08:49:37 GMT', rxMs)).toBe(Date.parse('1994-11-06T08:49:37.000Z'));
    expect(parseHttpDate('  \tThu, 29 Feb 2024 12:00:00 GMT \t ', rxMs)).toBe(Date.parse('2024-02-29T12:00:00.000Z'));
    expect(parseHttpDate('Thu, 01 Jan 1970 00:00:01 GMT', rxMs)).toBe(1000);

    // 2. rfc850-date
    expect(parseHttpDate('Sunday, 06-Nov-94 08:49:37 GMT', rxMs)).toBe(Date.parse('1994-11-06T08:49:37.000Z'));

    // 3. asctime-date（单日双空格、两位补零日与两位数日，全部按 UTC 解析）
    expect(parseHttpDate('Sun Nov  6 08:49:37 1994', rxMs)).toBe(Date.parse('1994-11-06T08:49:37.000Z'));
    expect(parseHttpDate('Sun Nov 06 08:49:37 1994', rxMs)).toBe(Date.parse('1994-11-06T08:49:37.000Z'));
    expect(parseHttpDate('Sun Nov 16 08:49:37 1994', rxMs)).toBe(Date.parse('1994-11-16T08:49:37.000Z'));
  });

  it('rfc850-date 两位年份严格按接收时刻 UTC 未来 50 年完整时刻为上界，超出则减 100 年', () => {
    const rxMs = Date.parse('2026-06-15T12:00:00.000Z');

    // 恰好等于未来 50 年：2076-06-15 12:00:00 GMT -> 2076
    expect(parseHttpDate('Monday, 15-Jun-76 12:00:00 GMT', rxMs)).toBe(Date.parse('2076-06-15T12:00:00.000Z'));
    // 超过未来 50 年 1 秒：2076-06-15 12:00:01 GMT -> 1976
    expect(parseHttpDate('Monday, 15-Jun-76 12:00:01 GMT', rxMs)).toBe(Date.parse('1976-06-15T12:00:01.000Z'));
    // 未来 50 年带毫秒接收时刻：12:00:00.500Z 允许 12:00:00 -> 2076，12:00:01 -> 1976
    const rxWithMs = Date.parse('2026-06-15T12:00:00.500Z');
    expect(parseHttpDate('Monday, 15-Jun-76 12:00:00 GMT', rxWithMs)).toBe(Date.parse('2076-06-15T12:00:00.000Z'));
    expect(parseHttpDate('Monday, 15-Jun-76 12:00:01 GMT', rxWithMs)).toBe(Date.parse('1976-06-15T12:00:01.000Z'));

    // 跨世纪窗口：2075 年接收 20 年 -> 2120（未来 45 年 <= 50 年）；接收 26 年 -> 2026（过去 49 年）
    const rx2075 = Date.parse('2075-06-15T00:00:00.000Z');
    expect(parseHttpDate('Saturday, 15-Jun-20 00:00:00 GMT', rx2075)).toBe(Date.parse('2120-06-15T00:00:00.000Z'));
    expect(parseHttpDate('Monday, 15-Jun-26 00:00:00 GMT', rx2075)).toBe(Date.parse('2026-06-15T00:00:00.000Z'));

    // 闰日两位年份：2000 是闰年，2100 不是闰年
    expect(parseHttpDate('Tuesday, 29-Feb-00 00:00:00 GMT', rxMs)).toBe(Date.parse('2000-02-29T00:00:00.000Z'));
    const rx2060 = Date.parse('2060-06-15T00:00:00.000Z');
    expect(parseHttpDate('Monday, 29-Feb-00 00:00:00 GMT', rx2060)).toBeUndefined();
  });

  it('四位年份按字面处理，拒绝 0000-0099 映射为 1900s、日历溢出、闰秒 60 与数值串', () => {
    const rxMs = Date.parse('2026-06-15T12:00:00.000Z');

    const rejectedDates = [
      // 四位年份 0094 不得被 Date.UTC 转成 1994
      'Sun, 06 Nov 0094 08:49:37 GMT',
      'Sun Nov  6 08:49:37 0094',
      // 1970-01-01T00:00:00Z 时间戳为 0，不在 (0, MAX] 内
      'Thu, 01 Jan 1970 00:00:00 GMT',
      // 日历溢出
      'Fri, 29 Feb 2025 12:00:00 GMT',
      'Fri, 30 Feb 2024 12:00:00 GMT',
      'Thu, 31 Apr 2026 12:00:00 GMT',
      'Thu, 00 Jan 2026 12:00:00 GMT',
      'Thu, 32 Jan 2026 12:00:00 GMT',
      'Sun Feb 30 12:00:00 2024',
      'Sun Nov  0 08:49:37 1994',
      // 闰秒 60 与非法时分秒
      'Thu, 31 Dec 2026 23:59:60 GMT',
      'Thursday, 31-Dec-26 23:59:60 GMT',
      'Thu Dec 31 23:59:60 2026',
      'Thu, 31 Dec 2026 24:00:00 GMT',
      'Thu, 31 Dec 2026 23:60:00 GMT',
      // 数值串与非 RFC 9110 格式
      '1700000000000',
      '1700000000',
      '2026-06-15T12:00:00Z',
      'Sun, 06 Nov 1994 08:49:37 UTC',
      'Sun, 06 Nov 1994 08:49:37 +0000',
      'sun, 06 Nov 1994 08:49:37 GMT',
      'Sun, 06 nov 1994 08:49:37 GMT',
      'Sun Nov 6 08:49:37 1994',
      'Sun, 06 Nov 1994 08:49:37 GMT\r\n',
      '',
      '   ',
    ];

    for (const candidate of rejectedDates) {
      expect(parseHttpDate(candidate, rxMs), `应拒绝日期: ${candidate}`).toBeUndefined();
    }
  });

  it('响应头大小写无关提取、保留 Headers.get 接收者、拒绝重复头/数组/抛错读取，并校验 512 KiB 上下界', () => {
    const baseMs = Date.parse('2026-06-15T12:00:00.000Z');
    const targetDate = 'Mon, 15 Jun 2026 12:01:00 GMT';
    const expectedMs = Date.parse('2026-06-15T12:01:00.000Z');

    // 普通对象与微信 res.header 大小写无关
    expect(extractDateHeader({ Date: targetDate }, baseMs)).toEqual({
      ok: true,
      timestampMs: expectedMs,
      contentLength: undefined,
    });
    expect(extractDateHeader({ dAtE: targetDate, 'CONTENT-LENGTH': String(MAX_RESPONSE_BYTES) }, baseMs)).toEqual({
      ok: true,
      timestampMs: expectedMs,
      contentLength: MAX_RESPONSE_BYTES,
    });

    // 512 KiB 上界（524288 采纳，524289 拒绝）
    expect(extractDateHeader({ date: targetDate, 'content-length': 524_288 }, baseMs).ok).toBe(true);
    expect(extractDateHeader({ date: targetDate, 'content-length': '524288' }, baseMs).ok).toBe(true);
    expect(extractDateHeader({ date: targetDate, 'content-length': 524_289 }, baseMs)).toEqual({
      ok: false,
      reason: 'payload-too-large',
    });
    expect(extractDateHeader({ date: targetDate, 'Content-Length': '524289' }, baseMs)).toEqual({
      ok: false,
      reason: 'payload-too-large',
    });
    expect(extractDateHeader({ date: targetDate, 'Content-Length': '100, 524289' }, baseMs)).toEqual({
      ok: false,
      reason: 'payload-too-large',
    });

    // 原生 Fetch Headers：正常读取与 append 重复头拒绝
    const fetchHeaders = new Headers({ Date: targetDate, 'Content-Length': '524288' });
    expect(extractDateHeader(fetchHeaders, baseMs)).toEqual({
      ok: true,
      timestampMs: expectedMs,
      contentLength: 524_288,
    });

    const dupFetchHeaders = new Headers();
    dupFetchHeaders.append('Date', targetDate);
    dupFetchHeaders.append('Date', 'Mon, 15 Jun 2026 12:02:00 GMT');
    expect(extractDateHeader(dupFetchHeaders, baseMs).ok).toBe(false);

    // 私有字段类验证 Headers.get 保留 receiver（解构调用会直接抛出 TypeError）
    class StrictReceiverHeaders {
      readonly #date: string;
      readonly #length: string;

      constructor(date: string, length: string) {
        this.#date = date;
        this.#length = length;
      }

      get(name: string): string | null {
        const lower = name.toLowerCase();
        if (lower === 'date') {
          return this.#date;
        }
        if (lower === 'content-length') {
          return this.#length;
        }
        return null;
      }
    }
    expect(extractDateHeader(new StrictReceiverHeaders(targetDate, '524288'), baseMs)).toEqual({
      ok: true,
      timestampMs: expectedMs,
      contentLength: 524_288,
    });

    // Map 大小写无关提取与重复键拒绝
    const mapHeaders = new Map<string, string>([['DATE', targetDate]]);
    expect(extractDateHeader(mapHeaders, baseMs).ok).toBe(true);
    const dupMapHeaders = new Map<string, string>([
      ['Date', targetDate],
      ['date', targetDate],
    ]);
    expect(extractDateHeader(dupMapHeaders, baseMs)).toEqual({ ok: false, reason: 'duplicate-date' });

    // 普通对象重复同名头与数组 Date 拒绝
    expect(extractDateHeader({ Date: targetDate, date: targetDate }, baseMs)).toEqual({
      ok: false,
      reason: 'duplicate-date',
    });
    expect(extractDateHeader({ Date: [targetDate] }, baseMs)).toEqual({ ok: false, reason: 'invalid-date' });
    expect(extractDateHeader({ Date: expectedMs }, baseMs)).toEqual({ ok: false, reason: 'invalid-date' });
    expect(extractDateHeader([targetDate], baseMs)).toEqual({ ok: false, reason: 'invalid-headers' });
    expect(extractDateHeader(null, baseMs)).toEqual({ ok: false, reason: 'invalid-headers' });

    // 带 get() 但同时含重复自有 Date 键时同样拒绝
    const dupGetterHeaders = {
      Date: targetDate,
      date: targetDate,
      get(_name: string): string {
        return targetDate;
      },
    };
    expect(extractDateHeader(dupGetterHeaders, baseMs)).toEqual({ ok: false, reason: 'duplicate-date' });

    // 读取抛错保护（Date getter、Content-Length getter、Headers.get 与 Proxy ownKeys）
    const throwingGetterObj = {};
    Object.defineProperty(throwingGetterObj, 'Date', {
      enumerable: true,
      get() {
        throw new Error('getter explosion');
      },
    });
    expect(extractDateHeader(throwingGetterObj, baseMs)).toEqual({ ok: false, reason: 'read-error' });

    const throwingLengthObj: Record<string, unknown> = { Date: targetDate };
    Object.defineProperty(throwingLengthObj, 'Content-Length', {
      enumerable: true,
      get() {
        throw new Error('content-length getter explosion');
      },
    });
    expect(extractDateHeader(throwingLengthObj, baseMs)).toEqual({ ok: false, reason: 'read-error' });

    const throwingOwnKeysProxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('ownKeys explosion');
        },
      },
    );
    expect(extractDateHeader(throwingOwnKeysProxy, baseMs)).toEqual({ ok: false, reason: 'read-error' });

    const throwingGetHeaders = {
      get(_name: string): string {
        throw new Error('get() explosion');
      },
    };
    expect(extractDateHeader(throwingGetHeaders, baseMs)).toEqual({ ok: false, reason: 'read-error' });
  });

  it.each([
    {
      label: '已撤销的响应头代理',
      headers() {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    },
    {
      label: 'Content-Length 数组首项读取抛错',
      headers(date: string) {
        const lengths: unknown[] = [];
        Object.defineProperty(lengths, '0', {
          get() {
            throw new Error('cannot read length');
          },
        });
        return { Date: date, 'Content-Length': lengths };
      },
    },
    {
      label: 'Content-Length 循环数组',
      headers(date: string) {
        const lengths: unknown[] = [];
        lengths.push(lengths);
        return new Map<string, unknown>([
          ['Date', date],
          ['Content-Length', lengths],
        ]);
      },
    },
    {
      label: 'Content-Length 深层嵌套数组',
      headers(date: string) {
        let lengths: unknown = 1;
        for (let i = 0; i < 256; i += 1) {
          lengths = [lengths];
        }
        return { get: (name: string) => (name === 'date' ? date : lengths) };
      },
    },
    {
      label: 'Content-Length 已撤销的代理',
      headers(date: string) {
        const { proxy, revoke } = Proxy.revocable([], {});
        revoke();
        return { Date: date, 'Content-Length': proxy };
      },
    },
  ])('D5 拒绝 $label，校准前后均不改变状态、缓存通知或节拍', ({ headers }) => {
    const { publicClock: clock, internal } = createCoreClockBundle({ referenceClock: { wallNow: Date.now } });
    const notify = vi.fn();
    const persist = vi.fn();
    const stop = clock.subscribe(notify);
    const stopPersist = internal.onLiveCalibrated(persist);
    const sample = headers('Mon, 15 Jun 2026 12:06:00 GMT');
    const base = Date.now();
    for (const calibrated of [false, true]) {
      if (calibrated) {
        expect(clock.syncByTimestamp(Date.now() + 300_000)).toBe(true);
      }
      const snapshot = clock.getSnapshot();
      const reference = internal.getLastLiveSampleReference();
      const seq = internal.getCalibrationSeq();
      notify.mockClear();
      persist.mockClear();
      vi.advanceTimersByTime(250);
      expect(clock.syncByHeaders(sample)).toBe(false);
      expect(extractDateHeader(sample, base).ok).toBe(false);
      expect(clock.getSnapshot()).toBe(snapshot);
      expect(snapshot.isRelativeAccurate).toBe(calibrated);
      expect(internal.hasLiveCalibration()).toBe(calibrated);
      expect(internal.getOffset()).toBe(calibrated ? 300_000 : undefined);
      expect(internal.getLastLiveSampleReference()).toBe(reference);
      expect(internal.getCalibrationSeq()).toBe(seq);
      expect(clock.now()).toBe(snapshot.time + 250);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(749);
      expect(notify).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(clock.getSnapshot().time).toBe(snapshot.time + 1000);
      expect(persist).not.toHaveBeenCalled();
    }
    stopPersist();
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('手动传头不探测 Age，仍按原有 Date 与体积上限校验', () => {
    const date = 'Wed, 01 Jan 2025 00:00:00 GMT';
    const receivedAtMs = Date.UTC(2025, 0, 1);
    const headers = {
      Date: date,
      'Content-Length': '524288',
      get Age() {
        throw new Error('手动校时无需探测 Age');
      },
    };
    expect(extractDateHeader(headers, receivedAtMs)).toEqual({
      ok: true,
      timestampMs: receivedAtMs,
      contentLength: 524_288,
    });
    Object.defineProperty(headers, 'Content-Length', { value: '524289' });
    expect(extractDateHeader(headers, receivedAtMs)).toEqual({ ok: false, reason: 'payload-too-large' });
  });

  it('坏样本不污染已校准偏移、可信标记、快照引用与订阅通知', () => {
    const baseMs = Date.parse('2026-06-15T12:00:00.000Z');
    const { publicClock, internal } = createCoreClockBundle({
      referenceClock: createFixedClock(baseMs),
    });

    const listener = vi.fn();
    const unsub = publicClock.subscribe(listener);

    // 首次合法校时
    expect(publicClock.syncByHeaders({ Date: 'Mon, 15 Jun 2026 12:05:00 GMT' })).toBe(true);
    const calibratedSnap = publicClock.getSnapshot();
    expect(calibratedSnap).toEqual({
      time: Date.parse('2026-06-15T12:05:00.000Z'),
      isRelativeAccurate: true,
    });
    expect(internal.getOffset()).toBe(300_000);
    expect(listener).toHaveBeenCalledTimes(1);

    // 一系列坏样本全部返回 false，状态与快照引用纹丝不动
    expect(publicClock.syncByHeaders({ Date: 'Mon, 15 Jun 2026 12:06:00 GMT', 'Content-Length': '524289' })).toBe(
      false,
    );
    expect(
      publicClock.syncByHeaders({ Date: 'Mon, 15 Jun 2026 12:06:00 GMT', date: 'Mon, 15 Jun 2026 12:06:00 GMT' }),
    ).toBe(false);
    expect(publicClock.syncByHeaders({ Date: 'Thu, 31 Dec 2026 23:59:60 GMT' })).toBe(false);
    expect(publicClock.syncByHeaders({ Date: '1781525160000' })).toBe(false);
    expect(publicClock.syncByTimestamp(Number.NaN)).toBe(false);

    expect(publicClock.getSnapshot()).toBe(calibratedSnap);
    expect(internal.getOffset()).toBe(300_000);
    expect(publicClock.getSnapshot().isRelativeAccurate).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    unsub();
  });
});
