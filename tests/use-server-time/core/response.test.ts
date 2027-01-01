import { AxiosHeaders } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { MAX_TIMESTAMP_MS } from '../../../packages/use-server-time/src/core/guards.js';
import { selectAutomaticResponseCandidate } from '../../../packages/use-server-time/src/core/response.js';
import { normalizeServerTimeSyncOptions } from '../../../packages/use-server-time/src/core/sync-options.js';

const time = 1_735_689_600_000;
const date = 'Wed, 01 Jan 2025 00:00:00 GMT';
const dateChoice = { kind: 'date', timestampMs: time };
const headerOptions = normalizeServerTimeSyncOptions({ timestampHeader: 'X-SERVER-MS' });

describe('自动校时响应选择', () => {
  it.each([
    {
      mode: '无配置',
      withHeader: false,
      withBody: false,
      kind: 'date',
      offset: 0,
      headerReads: 0,
      bodyReads: 0,
      dateReads: 1,
    },
    {
      mode: '只配头',
      withHeader: true,
      withBody: false,
      kind: 'timestamp',
      offset: 123,
      headerReads: 1,
      bodyReads: 0,
      dateReads: 0,
    },
    {
      mode: '只配正文',
      withHeader: false,
      withBody: true,
      kind: 'timestamp',
      offset: 456,
      headerReads: 0,
      bodyReads: 1,
      dateReads: 0,
    },
    {
      mode: '头和正文都配',
      withHeader: true,
      withBody: true,
      kind: 'timestamp',
      offset: 123,
      headerReads: 1,
      bodyReads: 0,
      dateReads: 0,
    },
  ])(
    'B1 $mode 按优先级只读取并选择一个候选',
    ({ withHeader, withBody, kind, offset, headerReads, bodyReads, dateReads }) => {
      const data = { rows: [{ ms: time + 456 }] };
      const readBody = vi.fn(() => data);
      const pick = vi.fn(function (this: unknown, value: unknown) {
        expect(this).toBeUndefined();
        if (typeof value !== 'object' || value === null || !('rows' in value) || !Array.isArray(value.rows)) return;
        const row: unknown = value.rows[0];
        if (typeof row !== 'object' || row === null || !('ms' in row)) return;
        return row.ms;
      });
      const options = normalizeServerTimeSyncOptions({
        timestampHeader: withHeader ? 'X-SERVER-Ms' : undefined,
        getTimestampFromBody: withBody ? pick : undefined,
      });
      const readHeader = vi.fn(() => `\t ${time + 123} \t`);
      const readDate = vi.fn(() => date);
      const headers = Object.defineProperties(
        {},
        {
          'x-server-MS': { enumerable: true, get: readHeader },
          Date: { enumerable: true, get: readDate },
        },
      );

      const result = selectAutomaticResponseCandidate({
        readHeaders: () => headers,
        readBody,
        options,
        receivedAtMs: time,
      });
      expect(result).toEqual({ kind, timestampMs: time + offset });
      expect(readHeader).toHaveBeenCalledTimes(headerReads);
      expect(readBody).toHaveBeenCalledTimes(bodyReads);
      expect(pick).toHaveBeenCalledTimes(bodyReads);
      expect(readDate).toHaveBeenCalledTimes(dateReads);
      if (bodyReads !== 0) {
        expect(pick.mock.calls[0]).toHaveLength(1);
        expect(pick.mock.calls[0]?.[0]).toBe(data);
      }
    },
  );

  it.each([
    { name: '普通对象', headers: { 'X-sErVeR-ms': String(time + 123), Date: date } },
    {
      name: 'Map',
      headers: new Map([
        ['X-sErVeR-ms', String(time + 123)],
        ['Date', date],
      ]),
    },
    { name: 'Fetch Headers', headers: new Headers({ 'X-sErVeR-ms': String(time + 123), Date: date }) },
    { name: 'AxiosHeaders', headers: new AxiosHeaders({ 'X-sErVeR-ms': String(time + 123), Date: date }) },
    { name: '微信头', headers: { 'X-sErVeR-ms': time + 123, dAtE: date } },
  ])('$name 按 ASCII 大小写无关提取唯一毫秒头', ({ headers }) => {
    expect(
      selectAutomaticResponseCandidate({ readHeaders: () => headers, receivedAtMs: time, options: headerOptions }),
    ).toEqual({ kind: 'timestamp', timestampMs: time + 123 });
  });

  it('保留 get 的接收者，并在毫秒头胜出时不探测 Date', () => {
    class GetOnlyHeaders {
      #timestamp = time + 123;
      get(name: string) {
        if (name === 'x-server-ms') return this.#timestamp;
        if (name.toLowerCase() === 'date') throw new Error('不应读取日期');
        return null;
      }
    }
    const headers = new GetOnlyHeaders();
    const get = vi.spyOn(headers, 'get');
    const result = selectAutomaticResponseCandidate({
      readHeaders: () => headers,
      receivedAtMs: time,
      options: headerOptions,
    });
    expect(result).toEqual({ kind: 'timestamp', timestampMs: time + 123 });
    expect(get.mock.calls.flat().every((name) => name.toLowerCase() !== 'date')).toBe(true);
  });

  it.each([
    { name: '最小正整数', raw: 1, expected: 1 },
    { name: 'Date 最大范围', raw: MAX_TIMESTAMP_MS, expected: MAX_TIMESTAMP_MS },
    { name: '空格制表符和前导零', raw: '\t 0001 \t', expected: 1 },
    { name: '上界数字串', raw: String(MAX_TIMESTAMP_MS), expected: MAX_TIMESTAMP_MS },
  ])('合法毫秒头 $name 按毫秒解释', ({ raw, expected }) => {
    const result = selectAutomaticResponseCandidate({
      readHeaders: () => ({ 'x-server-ms': raw, Date: date }),
      receivedAtMs: time,
      options: headerOptions,
    });
    expect(result).toEqual({ kind: 'timestamp', timestampMs: expected });
  });

  it.each([
    { name: '缺失', headers: { Date: date } },
    { name: '同值大小写双键', headers: { Date: date, 'X-Server-Ms': time, 'x-server-ms': time } },
    {
      name: 'Map 双键',
      headers: new Map([
        ['Date', date],
        ['X-Server-Ms', String(time)],
        ['x-server-ms', String(time)],
      ]),
    },
    {
      name: 'AxiosHeaders 自有双键',
      headers: Object.assign(new AxiosHeaders({ Date: date }), { 'X-Server-Ms': time, 'x-server-ms': time }),
    },
    {
      name: 'Fetch Headers 拼接',
      headers: new Headers([
        ['Date', date],
        ['X-Server-Ms', String(time)],
        ['x-server-ms', String(time)],
      ]),
    },
    {
      name: '属性访问抛错',
      headers: {
        Date: date,
        get 'x-server-ms'() {
          throw new Error('字段无法读取');
        },
      },
    },
    {
      name: 'get 仅对毫秒字段抛错',
      headers: {
        get(name: string) {
          if (name === 'x-server-ms') throw new Error('字段无法读取');
          return name === 'date' ? date : null;
        },
      },
    },
  ])('毫秒头 $name 时只读一次正文并保留原始顶层数组', ({ headers }) => {
    const data = [{ ms: time + 456 }];
    const readBody = vi.fn(() => data);
    const pick = vi.fn((value: unknown) => {
      if (!Array.isArray(value)) return;
      const first: unknown = value[0];
      if (typeof first !== 'object' || first === null || !('ms' in first)) return;
      return first.ms;
    });
    const options = normalizeServerTimeSyncOptions({ timestampHeader: 'x-server-ms', getTimestampFromBody: pick });
    const result = selectAutomaticResponseCandidate({
      readHeaders: () => headers,
      receivedAtMs: time,
      options,
      readBody,
    });
    expect(result).toEqual({ kind: 'timestamp', timestampMs: time + 456 });
    expect(readBody).toHaveBeenCalledTimes(1);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(pick.mock.calls[0]).toHaveLength(1);
    expect(pick.mock.calls[0]?.[0]).toBe(data);
  });

  it('拒绝非法毫秒头的类型、数值和字符串格式，再读同一响应 Date', () => {
    const invalid = [
      null,
      '',
      ' \t',
      [time],
      '1, 2',
      '+1',
      '-1',
      '1e3',
      '1.0',
      '1\r\n',
      '１',
      '0',
      0,
      -1,
      1.5,
      true,
      NaN,
      Infinity,
      MAX_TIMESTAMP_MS + 1,
      {},
      String(MAX_TIMESTAMP_MS + 1),
    ];
    for (const value of invalid) {
      const result = selectAutomaticResponseCandidate({
        readHeaders: () => ({ 'x-server-ms': value, Date: date }),
        receivedAtMs: time,
        options: headerOptions,
      });
      expect(result).toEqual(dateChoice);
    }
  });

  it('头容器缺失仍可从正文取毫秒，并允许最小值和最大值', () => {
    for (const [headers, value] of [
      [undefined, 1],
      [null, MAX_TIMESTAMP_MS],
    ]) {
      const readBody = vi.fn(() => value);
      const pick = vi.fn((data: unknown) => data);
      const result = selectAutomaticResponseCandidate({
        readHeaders: () => headers,
        receivedAtMs: time,
        readBody,
        options: normalizeServerTimeSyncOptions({ getTimestampFromBody: pick }),
      });
      expect(readBody).toHaveBeenCalledTimes(1);
      expect(pick.mock.calls).toEqual([[value]]);
      expect(result).toEqual({ kind: 'timestamp', timestampMs: value });
    }
  });

  it('正文抛错或选择器抛错时回退标准日期，正文只读一次', () => {
    const throwing = vi.fn(() => {
      throw new Error('读取失败');
    });
    const pick = vi.fn(() => {
      throw new Error('业务选择器失败');
    });
    const options = normalizeServerTimeSyncOptions({ getTimestampFromBody: pick });
    const input = { readHeaders: () => ({ Date: date }), receivedAtMs: time, options };
    expect(selectAutomaticResponseCandidate({ ...input, readBody: throwing })).toEqual(dateChoice);
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(pick).not.toHaveBeenCalled();

    const readBody = vi.fn(() => null);
    expect(selectAutomaticResponseCandidate({ ...input, readBody })).toEqual(dateChoice);
    expect(readBody).toHaveBeenCalledTimes(1);
    expect(pick.mock.calls).toEqual([[null]]);
  });

  it('正文结果只收正安全整数，不读取异步结果的 then 或转换字符串', () => {
    const readThen = vi.fn(() => {
      throw new Error('不能执行返回对象');
    });
    const thenable = Object.defineProperty({}, 'then', { get: readThen });
    for (const value of [
      undefined,
      null,
      false,
      0,
      -1,
      0.5,
      Infinity,
      NaN,
      MAX_TIMESTAMP_MS + 1,
      String(time),
      [],
      thenable,
      Promise.resolve(time),
    ]) {
      const pick = vi.fn(() => value);
      const input = {
        readHeaders: () => ({ Date: date }),
        receivedAtMs: time,
        readBody: () => null,
        options: normalizeServerTimeSyncOptions({ getTimestampFromBody: pick }),
      };
      expect(selectAutomaticResponseCandidate(input)).toEqual(dateChoice);
      expect(pick.mock.calls).toEqual([[null]]);
    }
    expect(readThen).not.toHaveBeenCalled();
  });

  it.each([
    { name: '没有头或正文', headers: undefined },
    { name: 'Date 非法日历', headers: { Date: 'Sat, 30 Feb 2024 00:00:00 GMT' } },
    { name: 'Date 闰秒', headers: { Date: 'Wed, 01 Jan 2025 00:00:60 GMT' } },
    { name: 'Date 数组', headers: { Date: [date] } },
    { name: 'Date 可见双键', headers: { Date: date, date } },
    {
      name: 'Fetch 合并 Date',
      headers: new Headers([
        ['Date', date],
        ['Date', date],
      ]),
    },
    {
      name: 'Date 取值抛错',
      headers: {
        get Date() {
          throw new Error('日期不可读');
        },
      },
    },
  ])('$name 只令当前候选不可用', ({ headers }) => {
    expect(selectAutomaticResponseCandidate({ readHeaders: () => headers, receivedAtMs: time })).toEqual({
      kind: 'unusable',
    });
  });

  it('用传入的接收墙钟解析三种 Date 格式及两位年份 50 年边界', () => {
    const futureDateMs = Date.UTC(2076, 5, 15, 12);
    const boundary = Date.UTC(2026, 5, 15, 12);
    const rfc850 = 'Monday, 15-Jun-76 12:00:00 GMT';
    for (const Date of ['Mon, 15 Jun 2076 12:00:00 GMT', rfc850, 'Mon Jun 15 12:00:00 2076']) {
      expect(selectAutomaticResponseCandidate({ readHeaders: () => ({ Date }), receivedAtMs: boundary })).toEqual({
        kind: 'date',
        timestampMs: futureDateMs,
      });
    }
    expect(
      selectAutomaticResponseCandidate({ readHeaders: () => ({ Date: rfc850 }), receivedAtMs: boundary - 1000 }),
    ).toEqual({ kind: 'date', timestampMs: Date.UTC(1976, 5, 15, 12) });
  });

  it('两位年份回退到 1894 年时拒绝负毫秒候选', () => {
    const result = selectAutomaticResponseCandidate({
      readHeaders: () => ({ Date: 'Sunday, 06-Nov-94 08:49:37 GMT' }),
      receivedAtMs: Date.UTC(1944, 10, 6, 8, 49, 36),
    });
    expect(result).toEqual({ kind: 'unusable' });
  });

  it.each<{ name: string; readHeaders: () => unknown }>([
    { name: '年龄为 0', readHeaders: () => ({ Age: 0 }) },
    { name: '年龄为空值', readHeaders: () => ({ aGe: undefined }) },
    { name: '年龄异常', readHeaders: () => ({ Age: 'unknown' }) },
    {
      name: '年龄重复',
      readHeaders: () =>
        new Map([
          ['Age', '0'],
          ['age', ''],
        ]),
    },
    { name: 'Fetch 年龄可见', readHeaders: () => new Headers({ Age: '' }) },
    {
      name: '年龄探测抛错',
      readHeaders: () => ({
        get(name: string) {
          if (name === 'age') throw new Error('年龄读取失败');
        },
      }),
    },
    {
      name: '整个头容器读取抛错',
      readHeaders: () => {
        throw new Error('头读取失败');
      },
    },
    {
      name: '头容器枚举抛错',
      readHeaders: () =>
        new Proxy(
          {},
          {
            ownKeys() {
              throw new Error('头枚举失败');
            },
          },
        ),
    },
    {
      name: '容器 get 读取抛错',
      readHeaders: () => ({
        get get() {
          throw new Error('头不可读');
        },
      }),
    },
    {
      name: '长度取值抛错',
      readHeaders: () => ({
        get 'Content-Length'() {
          throw new Error('长度不可读');
        },
      }),
    },
    { name: '长度超过上限一字节', readHeaders: () => ({ 'CONTENT-LENGTH': 524_289 }) },
    { name: '多长度键之一超限', readHeaders: () => ({ 'content-length': '1', 'Content-Length': '524289' }) },
    { name: '合并长度片段之一超限', readHeaders: () => new Headers({ 'Content-Length': '524288,  524289' }) },
    {
      name: '长度为循环数组',
      readHeaders: () => {
        const cyclic: unknown[] = [];
        cyclic.push(cyclic);
        return { 'content-length': cyclic };
      },
    },
  ])('$name 整份拒绝且正文零读', ({ readHeaders }) => {
    const readBody = vi.fn(() => time);
    const pick = vi.fn(() => time);
    const options = normalizeServerTimeSyncOptions({ timestampHeader: 'x-server-ms', getTimestampFromBody: pick });
    expect(selectAutomaticResponseCandidate({ readHeaders, receivedAtMs: time, readBody, options })).toEqual({
      kind: 'rejected',
    });
    expect(readBody).not.toHaveBeenCalled();
    expect(pick).not.toHaveBeenCalled();
  });

  it('已知缓存整份拒绝，头和正文都不读取', () => {
    const readHeaders = vi.fn(() => ({ Date: date }));
    const readBody = vi.fn(() => time);
    const pick = vi.fn(() => time);
    const result = selectAutomaticResponseCandidate({
      readHeaders,
      receivedAtMs: time,
      readBody,
      knownCached: true,
      options: normalizeServerTimeSyncOptions({ getTimestampFromBody: pick }),
    });
    expect(result).toEqual({ kind: 'rejected' });
    expect(readHeaders).not.toHaveBeenCalled();
    expect(readBody).not.toHaveBeenCalled();
    expect(pick).not.toHaveBeenCalled();
  });

  it('缺失长度、少一字节和正好等于 524288 字节均继续选择正文', () => {
    for (const length of [undefined, '524287', '1, 524288']) {
      const readBody = vi.fn(() => time + 456);
      const input = {
        readHeaders: () => ({ 'content-length': length, Date: date }),
        receivedAtMs: time,
        readBody,
        options: normalizeServerTimeSyncOptions({ getTimestampFromBody: (data: unknown) => data }),
      };
      expect(selectAutomaticResponseCandidate(input)).toEqual({ kind: 'timestamp', timestampMs: time + 456 });
      expect(readBody).toHaveBeenCalledTimes(1);
    }
  });
});
