import { describe, expect, it, vi } from 'vitest';
import { createCoreClockBundle } from '../../../packages/use-server-time/src/core/index.js';
import type { AutoSampleBinding, AutoSampleCandidate } from '../../../packages/use-server-time/src/core/index.js';

const base = 1_735_689_600_000;
const origin = 'https://api.example';

function setup() {
  let now = 0;
  const wallNow = vi.fn(() => base + now);
  const bundle = createCoreClockBundle({ referenceClock: { wallNow } });
  const { internal, publicClock: clock } = bundle;
  const binding = internal.createAutoSampleBinding();
  const trace = vi.fn();
  internal.onLiveCalibrated(trace);

  function at(time: number): void {
    now = time;
  }

  function sample(
    kind: AutoSampleCandidate['kind'],
    value: number,
    receive: number,
    send?: number,
    commitAt = receive,
    source: string | null = origin,
    owner: AutoSampleBinding = binding,
  ): boolean | undefined {
    const identity = source ?? undefined;
    at(send ?? receive);
    const request = send === undefined ? undefined : internal.beginAutoRequest(owner, identity);
    if (send !== undefined && request === undefined) throw new Error('应能记录本次发送时刻');
    at(receive);
    const observation = internal.observeAutoSample(owner, request);
    at(commitAt);
    return observation?.commit({ kind, timestampMs: base + value }, { source: identity });
  }

  function state(offset: number, published: number, sequence: number): void {
    expect(clock.now() - base).toBe(now + offset);
    expect(clock.getSnapshot()).toEqual({ time: base + published, isRelativeAccurate: true });
    expect(Object.isFrozen(clock.getSnapshot())).toBe(true);
    expect(internal.getCalibrationSeq()).toBe(sequence);
    expect(trace).toHaveBeenCalledTimes(sequence);
    expect(internal.getOffset()).toBe(offset);
    expect(internal.hasActiveTimer()).toBe(false);
  }

  function converge(): void {
    expect(sample('date', 0, 899, 880)).toBe(true);
    expect(sample('date', 1000, 920, 901)).toBe(true);
  }

  return { ...bundle, clock, binding, trace, wallNow, at, sample, state, converge };
}

describe('同源日期窗口', () => {
  it.each([0, 985])('A1 首份保持单次估值，真实相位 %i', (phase) => {
    const { sample, state } = setup();
    expect(sample('date', 0, phase, phase)).toBe(true);
    state(0 - phase, 0, 1);
  });

  it('A2 有起点的两份日期跨秒后收窄到 +100', () => {
    const { sample, state } = setup();
    expect(sample('date', 0, 899, 880)).toBe(true);
    state(-899, 0, 1);
    expect(sample('date', 1000, 920, 901)).toBe(true);
    state(100, 1020, 2);
  });

  it('A3 相同的仅接收观测无法区分两个真实偏移', () => {
    const { sample, state, clock } = setup();
    expect(sample('date', 0, 899)).toBe(true);
    expect(sample('date', 1000, 920)).toBe(true);
    state(90.5, 1010.5, 2);
    expect([100, 600].map((offset) => clock.now() - (base + 920 + offset))).toEqual([-9.5, -509.5]);
  });

  it('A4 延迟抖动时相位窄窗仍可对应 1000 毫秒误差', () => {
    const { sample, state } = setup();
    expect(sample('date', 0, 1999)).toBe(true);
    expect(sample('date', 1000, 2001)).toBe(true);
    state(-1000, 1001, 2);
  });

  it('A5 同秒只改约束，快照、采纳、订阅、观察者与节拍不变', () => {
    const { sample, state, clock, internal } = setup();
    expect(sample('date', 0, 200, 0)).toBe(true);
    const notify = vi.fn();
    const before = clock.getSnapshot();
    const stop = clock.subscribe(notify);
    expect(internal.hasActiveTimer()).toBe(true);
    expect(sample('date', 0, 600, 500)).toBe(false);
    expect(clock.getSnapshot()).toBe(before);
    expect(notify).not.toHaveBeenCalled();
    expect(internal.hasActiveTimer()).toBe(true);
    stop();
    state(-200, 0, 1);
  });

  it('A5 跨秒宽窗先修到可行下界，仍可由单次日期替换', () => {
    const { sample, state } = setup();
    expect(sample('date', 0, 200, 0)).toBe(true);
    expect(sample('date', 1000, 1100, 1000)).toBe(true);
    state(-100, 1000, 2);
    expect(sample('date', 0, 1110, undefined, 1110, 'https://other.example')).toBe(true);
    state(-1110, 0, 3);
  });

  it('A6 恰宽 1000 不升级，同秒第三份追加约束后收窄', () => {
    const { sample, state } = setup();
    expect(sample('date', 0, 900, 800)).toBe(true);
    expect(sample('date', 1000, 1800, 1700)).toBe(true);
    state(-800, 1000, 2);
    expect(sample('date', 1000, 2795, 2790)).toBe(true);
    state(-795, 2000, 3);
    expect(sample('timestamp', 8020, 8020)).toBe(false);
    state(-795, 2000, 3);
  });

  it('A7 等宽跨秒不升级', () => {
    const { sample, state } = setup();
    expect(sample('date', 0, 899, 880)).toBe(true);
    expect(sample('date', 1000, 1899, 1880)).toBe(false);
    state(-899, 0, 1);
    expect(sample('timestamp', 1900, 1900)).toBe(true);
    state(0, 1900, 2);
  });

  it('A7 空交和倒序均保留窗口，下一份同秒收紧排他上界', () => {
    const { converge, sample, state, clock } = setup();
    converge();
    const before = clock.getSnapshot();
    expect(sample('date', 3000, 940, 930)).toBe(false);
    expect(sample('date', 0, 970, 960)).toBe(false);
    expect(clock.getSnapshot()).toBe(before);
    expect(sample('date', 1000, 1915, 1910)).toBe(true);
    state(85, 2000, 3);
  });

  it.each(['显式毫秒', '有界日期'])('A8 未知时延毫秒不会倒写受保护的%s', (quality) => {
    const { converge, sample, clock, state, at } = setup();
    if (quality === '显式毫秒') expect(clock.syncByTimestamp(base)).toBe(true);
    else converge();
    const explicit = quality === '显式毫秒';
    const before = clock.getSnapshot();
    expect(sample('timestamp', 10, 8020)).toBe(false);
    expect(clock.getSnapshot()).toBe(before);
    expect(clock.now() - (base + 10)).toBe(explicit ? 8010 : 8110);
    state(explicit ? 0 : 100, explicit ? 0 : 1020, explicit ? 1 : 2);
    at(8020);
    const same = clock.now();
    expect(clock.syncByTimestamp(same)).toBe(true);
    expect(clock.syncByTimestamp(base + 4000.5)).toBe(true);
    state(-4019.5, 4000.5, explicit ? 3 : 4);
  });

  it('A9 临时值只允许同源更优下界，同档改进不续期', () => {
    const { sample, state } = setup();
    expect(sample('timestamp', 10, 8020)).toBe(true);
    state(-8010, 10, 1);
    expect(sample('timestamp', 11, 8030)).toBe(false);
    expect(sample('timestamp', 50, 8035, undefined, 8035, null)).toBe(false);
    expect(sample('timestamp', 50, 8040)).toBe(true);
    state(-7990, 50, 2);
    expect(sample('date', 38000, 38019)).toBe(false);
    expect(sample('date', 38000, 38020)).toBe(true);
    state(-20, 38000, 3);
  });

  it('A9 有界毫秒可立即纠偏临时估值', () => {
    const { sample, state } = setup();
    expect(sample('timestamp', 10, 8020)).toBe(true);
    expect(sample('timestamp', 8060, 8060, 8050)).toBe(true);
    state(0, 8060, 2);
  });

  it('A9 同偏移的有界收窄推进采纳序号，不重复记录偏移变更', () => {
    const { sample, state, internal, trace } = setup();
    expect(sample('timestamp', 100, 0)).toBe(true);
    expect(sample('date', 0, 899, 880)).toBe(false);
    expect(sample('date', 1000, 920, 901)).toBe(true);
    state(100, 1020, 2);
    expect(internal.getOffsetChangeSeq()).toBe(1);
    expect(trace).toHaveBeenLastCalledWith(expect.objectContaining({ calibrationSeq: 2, offsetChanged: false }));
    expect(sample('timestamp', 2500, 2500, 2470)).toBe(false);
  });

  it('A9 临时毫秒更新不清除已保留的日期约束', () => {
    const { sample, state } = setup();
    expect(sample('timestamp', 10, 8020)).toBe(true);
    expect(sample('date', 9000, 9899, 9880)).toBe(false);
    expect(sample('timestamp', 2000, 9900)).toBe(true);
    expect(sample('date', 10000, 9920, 9901)).toBe(true);
    state(100, 10020, 3);
  });

  it('A9 临时保护到期后的新毫秒不继承旧日期约束', () => {
    const { sample, state } = setup();
    expect(sample('timestamp', 20, 20)).toBe(true);
    expect(sample('date', 30000, 29900, 29880)).toBe(false);
    expect(sample('timestamp', 30020, 30020)).toBe(true);
    expect(sample('date', 31000, 30920, 30901)).toBe(false);
    state(0, 30020, 2);
  });

  it('A10 有界质量只被更小的误差上界替换', () => {
    const { converge, sample, state } = setup();
    converge();
    expect(sample('timestamp', 1010, 1999, 1000)).toBe(false);
    state(100, 1020, 2);
    expect(sample('timestamp', 1110, 2010, 2000)).toBe(true);
    state(-900, 1110, 3);
    expect(sample('timestamp', 3000, 2020, 2010)).toBe(false);
    state(-900, 1110, 3);
  });

  it.each([
    ['发送到接收', 999, 0, true],
    ['发送到接收', 1000, 0, false],
    ['发送到接收', 8020, 0, false],
    ['接收到提交', 0, 999, true],
    ['接收到提交', 0, 1000, false],
    ['接收到提交', 0, 8020, false],
  ])('A10 耗时边界 %s，前段 %i 后段 %i', (_segment, receive, lag, accepted) => {
    const { sample, state, internal } = setup();
    const before = internal.getCalibrationSeq();
    expect(sample('timestamp', 10, receive, 0, receive + lag)).toBe(accepted);
    if (accepted) state(10 - receive, 10 + lag, 1);
    else expect(internal.getCalibrationSeq()).toBe(before);
  });

  it.each([
    [29990, 29999, 30001, false],
    [29999, 30001, 30001, false],
    [30000, 30000, 30000, true],
    [undefined, 29999, 30001, false],
    [undefined, 30000, 30000, true],
  ])('A12 到期按发出及接收，s=%s r=%i c=%i', (send, receive, commit, accepted) => {
    const { clock, sample, internal, state } = setup();
    expect(clock.syncByTimestamp(base)).toBe(true);
    const before = clock.getSnapshot();
    expect(sample('date', 31000, receive, send, commit)).toBe(accepted);
    if (accepted) state(1000, 31000, 2);
    else {
      expect(clock.getSnapshot()).toBe(before);
      expect(internal.getCalibrationSeq()).toBe(1);
    }
  });

  it('A12 手动日期受保护，期满可单次校准且不主动降级', () => {
    const { at, clock, state } = setup();
    const headers = { Date: new Date(base + 40_000).toUTCString() };
    expect(clock.syncByTimestamp(base)).toBe(true);
    at(29999);
    expect(clock.syncByHeaders(headers)).toBe(false);
    at(30000);
    state(0, 0, 1);
    expect(clock.syncByHeaders(headers)).toBe(true);
    state(10_000, 40_000, 2);
    at(30_001);
    expect(clock.syncByHeaders(headers)).toBe(true);
    state(9_999, 40_000, 3);
  });
});

describe('采样代次、终结与来源', () => {
  it('A13 窗口到期的 19 毫秒迟回不能覆盖后发响应', () => {
    const { at, sample, binding, internal, state } = setup();
    expect(sample('date', 0, 899, 880)).toBe(true);
    at(30880);
    const older = internal.beginAutoRequest(binding, origin);
    at(30890);
    const newer = internal.beginAutoRequest(binding, origin);
    if (older === undefined || newer === undefined) throw new Error('应能记录两份请求');
    at(30898);
    expect(internal.observeAutoSample(binding, newer)?.commit({ kind: 'date', timestampMs: base + 31000 })).toBe(true);
    at(30899);
    expect(internal.observeAutoSample(binding, older)).toBeUndefined();
    state(111, 31009, 2);
  });

  it.each([
    { first: 'A', second: 'B', observed: false, accepted: undefined, now: 400, published: 0, sequence: 1 },
    { first: 'B', second: 'A', observed: true, accepted: true, now: 1150, published: 1150, sequence: 2 },
  ])('T17 #157 嵌套先发 B、后发 A，$first 先回仅入窗', (expected) => {
    const { at, sample, wallNow, binding, internal, clock, trace } = setup();
    expect(sample('date', 0, 100, 100)).toBe(true);
    const snapshot = clock.getSnapshot();
    const sent: string[] = [];
    const send = (id: string) => {
      const request = internal.beginAutoRequest(binding, origin);
      if (request === undefined) throw new Error('应能记录本次发送时刻');
      sent.push(id);
      return request;
    };

    at(200);
    let nested: ReturnType<typeof internal.beginAutoRequest>;
    wallNow.mockImplementationOnce(() => {
      nested = send('B');
      at(201);
      return base + 201;
    });
    const outer = send('A');
    if (nested === undefined) throw new Error('应在起点读取中发起嵌套请求');
    expect(sent).toEqual(['B', 'A']);

    const first = expected.first === 'A' ? outer : nested;
    const second = expected.second === 'A' ? outer : nested;
    at(300);
    expect(internal.observeAutoSample(binding, first)?.commit({ kind: 'date', timestampMs: base })).toBe(false);
    expect(clock.getSnapshot()).toBe(snapshot);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(trace).toHaveBeenCalledTimes(1);

    at(500);
    const response = internal.observeAutoSample(binding, second);
    const accepted = response?.commit({ kind: 'date', timestampMs: base + 1000 });
    expect({
      observed: response !== undefined,
      accepted,
      now: clock.now() - base,
      published: clock.getSnapshot().time - base,
      unchangedSnapshot: clock.getSnapshot() === snapshot,
      sequence: internal.getCalibrationSeq(),
      notices: trace.mock.calls.length,
    }).toEqual({
      observed: expected.observed,
      accepted: expected.accepted,
      now: expected.now,
      published: expected.published,
      unchangedSnapshot: !expected.observed,
      sequence: expected.sequence,
      notices: expected.sequence,
    });
  });

  it.each(['同值采纳', '解绑', '参考换代'])('T17 #157 起点读钟中%s使旧的请求准备失效', (change) => {
    const { at, clock, wallNow, internal, binding } = setup();
    at(100);
    expect(clock.syncByTimestamp(base)).toBe(true);
    const snapshot = clock.getSnapshot();
    wallNow.mockImplementationOnce(() => {
      switch (change) {
        case '同值采纳':
          expect(clock.syncByTimestamp(base)).toBe(true);
          break;
        case '解绑':
          internal.releaseAutoSampleBinding(binding);
          break;
        default:
          internal.switchReferenceClock({ wallNow });
          break;
      }
      return base + 100;
    });
    expect(internal.beginAutoRequest(binding, origin)).toBeUndefined();
    expect(clock.getSnapshot()).toBe(snapshot);
    expect(internal.getCalibrationSeq()).toBe(change === '同值采纳' ? 2 : 1);
  });

  it('A13 第九来源淘汰最久未用的窗口，旧令牌失效且未推进采纳序号', () => {
    const { at, sample, binding, internal, state } = setup();
    expect(sample('timestamp', 10, 0)).toBe(true);
    expect(sample('date', 0, 21, 20)).toBe(false);
    at(22);
    const waiter = internal.beginAutoRequest(binding, origin);
    if (waiter === undefined) throw new Error('应能记录关联窗口的请求');
    for (let index = 1; index <= 7; index += 1) {
      expect(sample('date', 0, 22 + index, undefined, 22 + index, 'https://s' + index + '.example')).toBe(false);
    }
    expect(internal.observeAutoSample(binding, waiter)).toBeDefined();
    expect(sample('date', 0, 30, undefined, 30, 'https://s8.example')).toBe(false);
    expect(internal.observeAutoSample(binding, waiter)).toBeUndefined();
    state(10, 10, 1);
  });

  it('A13 解绑使在途与已经观测的旧任务失效，重绑可提交新样本', () => {
    const { at, sample, binding, internal, state } = setup();
    expect(sample('date', 0, 100, 99)).toBe(true);
    at(102);
    const request = internal.beginAutoRequest(binding, origin);
    if (request === undefined) throw new Error('应能记录解绑前起点');
    at(103);
    const observed = internal.observeAutoSample(binding, request);
    internal.releaseAutoSampleBinding(binding);
    expect(internal.observeAutoSample(binding, request)).toBeUndefined();
    expect(observed?.commit({ kind: 'timestamp', timestampMs: base + 500 })).toBe(false);
    const replacement = internal.createAutoSampleBinding();
    expect(sample('date', 1000, 105, 104, 105, origin, replacement)).toBe(true);
    state(895, 1000, 2);
  });

  it.each(['端口', '协议', '主机', '绑定与通道', '未知', '证据模型', '参考代'])('A14 不合并不同%s的证据', (axis) => {
    const { sample, state, binding, internal, wallNow } = setup();
    const firstSource = axis === '未知' ? null : origin;
    expect(sample('date', 0, 899, 880, 899, firstSource)).toBe(true);
    let source = firstSource;
    if (axis === '端口') source = origin + ':8443';
    if (axis === '协议') source = 'http://api.example';
    if (axis === '主机') source = 'https://other.example';
    const owner = axis === '绑定与通道' ? internal.createAutoSampleBinding() : binding;
    const sentAt = axis === '证据模型' ? undefined : 901;
    if (axis === '参考代') internal.switchReferenceClock({ wallNow });
    expect(sample('date', 1000, 920, sentAt, 920, source, owner)).toBe(true);
    state(80, 1000, 2);
  });

  it('A14 已知发送来源在最终标记未知时不会用于归并', () => {
    const { at, sample, state, binding, internal } = setup();
    expect(sample('date', 0, 899, 880)).toBe(true);
    at(901);
    const request = internal.beginAutoRequest(binding, origin);
    if (request === undefined) throw new Error('应能记录起点与逻辑来源');
    at(920);
    const observation = internal.observeAutoSample(binding, request);
    expect(observation?.commit({ kind: 'date', timestampMs: base + 1000 }, { source: undefined })).toBe(true);
    state(80, 1000, 2);
  });

  it('A14 同一可见来源背后的两个时钟只保证算例估计', () => {
    const { converge, state } = setup();
    converge();
    state(100, 1020, 2);
    expect(1020 - (920 - 500)).toBe(600);
    expect(1020 - (920 + 500)).toBe(-400);
  });

  it('A13 连续换系使旧观察失效，剩余保护跨两次换系仍在原截止点结束', () => {
    const { at, sample, binding, internal, state, clock, wallNow } = setup();
    expect(clock.syncByTimestamp(base)).toBe(true);
    at(10_000);
    const old = internal.observeAutoSample(binding);
    internal.switchReferenceClock({ wallNow: () => wallNow() + 60_000 });
    expect(clock.now()).toBe(base + 10_000);
    expect(old?.commit({ kind: 'timestamp', timestampMs: base + 20_000 })).toBe(false);
    at(20_000);
    internal.switchReferenceClock({ wallNow });
    expect(clock.now()).toBe(base + 20_000);
    expect(sample('date', 31000, 29999)).toBe(false);
    expect(sample('date', 31000, 30000)).toBe(true);
    state(1000, 31000, 2);
  });

  it('A13 本地参考倒退使旧窗与旧在途响应失效', () => {
    const { at, sample, binding, internal, state } = setup();
    expect(sample('date', 0, 899, 880)).toBe(true);
    at(901);
    const older = internal.beginAutoRequest(binding, origin);
    if (older === undefined) throw new Error('应能记录跳变前的起点');
    at(700);
    expect(internal.observeAutoSample(binding, older)).toBeUndefined();
    expect(sample('date', 1000, 920, 901)).toBe(true);
    state(80, 1000, 2);
  });

  it('A13 即时读钟观测到的墙钟倒退也作废随后的旧响应', () => {
    const { at, sample, binding, internal, state, clock } = setup();
    expect(sample('date', 0, 899, 880)).toBe(true);
    at(901);
    const older = internal.beginAutoRequest(binding, origin);
    if (older === undefined) throw new Error('应能记录跳变前的起点');
    at(700);
    expect(clock.now()).toBe(base - 199);
    at(910);
    expect(internal.observeAutoSample(binding, older)).toBeUndefined();
    expect(sample('date', 1000, 920, 911)).toBe(true);
    state(80, 1000, 2);
  });

  it('A13 已建立单调锚失效后，旧观测拒采，下次发布回落本地', () => {
    let fault = false;
    const { publicClock: clock, internal } = createCoreClockBundle({
      referenceClock: {
        wallNow: () => base + 10,
        readMonotonic: () => {
          if (fault) throw new Error('单调时钟故障');
          return { origin: base, now: 5 };
        },
      },
    });
    expect(clock.syncByTimestamp(base + 1000)).toBe(true);
    const binding = internal.createAutoSampleBinding();
    const observation = internal.observeAutoSample(binding);
    expect(observation?.referenceMs).toBe(base + 5);
    expect(observation?.receivedAtMs).toBe(base + 10);
    fault = true;
    expect(observation?.commit({ kind: 'date', timestampMs: base })).toBe(false);
    expect(internal.refreshNow()).toBe(false);
    expect(clock.getSnapshot()).toEqual({ time: base + 10, isRelativeAccurate: false });
    expect(internal.getOffset()).toBeUndefined();
    expect(internal.getCalibrationSeq()).toBe(1);
  });

  it('A13 取值期间显式同值采纳使外层观察失效', () => {
    const { binding, internal, state, clock } = setup();
    expect(clock.syncByTimestamp(base)).toBe(true);
    const before = clock.getSnapshot();
    const observation = internal.observeAutoSample(binding);
    expect(clock.syncByTimestamp(base)).toBe(true);
    expect(observation?.commit({ kind: 'timestamp', timestampMs: base + 500 })).toBe(false);
    expect(clock.getSnapshot()).toBe(before);
    state(0, 0, 2);
  });

  it('A13 提交读钟期间重入采纳，旧观察无法二次结算', () => {
    const { binding, internal, state, clock, wallNow } = setup();
    const observation = internal.observeAutoSample(binding);
    const candidate = { kind: 'timestamp', timestampMs: base + 10 } satisfies AutoSampleCandidate;
    const nested = vi.fn();
    wallNow.mockImplementationOnce(() => {
      nested(observation?.commit(candidate));
      expect(clock.syncByTimestamp(base + 100)).toBe(true);
      return base;
    });
    expect(observation?.commit(candidate)).toBe(false);
    expect(nested).toHaveBeenCalledExactlyOnceWith(false);
    state(100, 100, 1);
  });

  it('A13 末次身份复核中的内层约束不被外层覆盖', () => {
    const {
      sample: bounded,
      at: boundedAt,
      state: boundedState,
      internal: boundedInternal,
      binding: boundedBinding,
    } = setup();
    expect(bounded('date', 0, 200, 0)).toBe(true);
    boundedAt(500);
    const request = boundedInternal.beginAutoRequest(boundedBinding, origin);
    if (request === undefined) throw new Error('应能记录同窗发送');
    boundedAt(600);
    const observation = boundedInternal.observeAutoSample(boundedBinding);
    expect(
      observation?.commit(
        { kind: 'timestamp', timestampMs: base + 610 },
        {
          canCommit: () =>
            boundedInternal.observeAutoSample(boundedBinding, request)?.commit({ kind: 'date', timestampMs: base }) ===
            false,
        },
      ),
    ).toBe(false);
    boundedState(-200, 0, 1);
  });

  it('手动 Date 读取重入时，内层主动校准保留', () => {
    const { clock, state } = setup();
    const headers = {
      get date() {
        expect(clock.syncByTimestamp(base + 1)).toBe(true);
        return new Date(base + 1000).toUTCString();
      },
    };
    expect(clock.syncByHeaders(headers)).toBe(false);
    state(1, 1, 1);
  });
});

describe('时序和旧行为对照', () => {
  it.each([
    ['缺少可归属时刻', undefined, false],
    ['与最近采纳同一时刻', 100, false],
    ['晚于实际观察点', 121, false],
    ['严格更新且不晚于观察点', 110, true],
  ])('A13 没有质量保护时单独判序，%s', (_scenario, reliableAt, accepted) => {
    const { at, internal, clock, binding, state } = setup();
    const request = internal.beginAutoRequest(binding, origin);
    if (request === undefined) throw new Error('应能观测较早发起的请求');
    at(100);
    expect(clock.syncByHeaders({ Date: new Date(base + 1000).toUTCString() })).toBe(true);
    at(120);
    const observation = internal.observeAutoSample(binding, request);
    const sampleReferenceMs = reliableAt === undefined ? undefined : base + reliableAt;
    expect(observation?.commit({ kind: 'date', timestampMs: base + 2000 }, { sampleReferenceMs })).toBe(accepted);
    if (accepted) state(1890, 2010, 2);
    else state(900, 1000, 1);
  });

  it('销毁后已校准单调参考继续推进，迟到响应不能发布或启表', () => {
    let now = 0;
    const clearTimeout = vi.fn();
    const {
      publicClock: clock,
      disposableClock,
      internal,
    } = createCoreClockBundle({
      referenceClock: { wallNow: () => base + 90_000, readMonotonic: () => ({ origin: base, now }) },
      timers: { setTimeout: () => 0, clearTimeout },
    });
    const notify = vi.fn();
    clock.subscribe(notify);
    expect(clock.syncByTimestamp(base + 420_000)).toBe(true);
    const published = clock.getSnapshot();
    const binding = internal.createAutoSampleBinding();
    const observation = internal.observeAutoSample(binding);
    disposableClock.dispose();

    now = 350;
    expect(clock.now()).toBe(base + 420_350);
    expect(clock.getSnapshot()).toBe(published);
    expect(observation?.commit({ kind: 'timestamp', timestampMs: base + 300_000 })).toBe(false);
    expect(clock.syncByTimestamp(base + 300_000)).toBe(false);
    expect(clock.now()).toBe(base + 420_350);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(internal.getCalibrationSeq()).toBe(1);
    expect(internal.getSubscriberCount()).toBe(0);
    expect(internal.hasActiveTimer()).toBe(false);
    expect(clearTimeout.mock.calls).toEqual([[0], [0]]);
  });
});
