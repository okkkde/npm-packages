import { describe, expect, it, vi } from 'vitest';
import {
  equalServerTimeSyncOptions,
  normalizeServerTimeSyncOptions,
} from '../../../packages/use-server-time/src/core/sync-options.js';

describe('跨端校时绑定选项', () => {
  it('无配置、空对象和显式 undefined 字段等价', () => {
    const omitted = normalizeServerTimeSyncOptions();
    expect(equalServerTimeSyncOptions(omitted, normalizeServerTimeSyncOptions(undefined))).toBe(true);
    expect(equalServerTimeSyncOptions(omitted, normalizeServerTimeSyncOptions({}))).toBe(true);
    const explicit = normalizeServerTimeSyncOptions({ timestampHeader: undefined, getTimestampFromBody: undefined });
    expect(equalServerTimeSyncOptions(omitted, explicit)).toBe(true);
    expect(omitted.timestampHeader).toBeUndefined();
    expect(omitted.getTimestampFromBody).toBeUndefined();
  });

  it('只配头名时保留所有合法 HTTP 字段名字符并归一大小写', () => {
    const options = normalizeServerTimeSyncOptions({ timestampHeader: "!#$%&'*+-.^_`|~ABC123" });
    expect(options.timestampHeader).toBe("!#$%&'*+-.^_`|~abc123");
    expect(options.getTimestampFromBody).toBeUndefined();
  });

  it('只配正文选择器时保留函数引用且不执行', () => {
    const pick = vi.fn(() => 1);
    const options = normalizeServerTimeSyncOptions({ getTimestampFromBody: pick });
    expect(options.timestampHeader).toBeUndefined();
    expect(options.getTimestampFromBody).toBe(pick);
    expect(pick).not.toHaveBeenCalled();
  });

  it('双配按头名和函数引用比较，换闭包、换字段或省略均不等价', () => {
    const pick = () => 1;
    const both = normalizeServerTimeSyncOptions({ timestampHeader: 'X-Server-MS', getTimestampFromBody: pick });
    expect(
      equalServerTimeSyncOptions(
        both,
        normalizeServerTimeSyncOptions({ timestampHeader: 'x-server-ms', getTimestampFromBody: pick }),
      ),
    ).toBe(true);
    expect(
      equalServerTimeSyncOptions(
        both,
        normalizeServerTimeSyncOptions({ timestampHeader: 'x-alt-ms', getTimestampFromBody: pick }),
      ),
    ).toBe(false);
    expect(
      equalServerTimeSyncOptions(
        both,
        normalizeServerTimeSyncOptions({ timestampHeader: 'x-server-ms', getTimestampFromBody: () => 1 }),
      ),
    ).toBe(false);
    expect(equalServerTimeSyncOptions(both, normalizeServerTimeSyncOptions({ timestampHeader: 'x-server-ms' }))).toBe(
      false,
    );
    expect(equalServerTimeSyncOptions(both, normalizeServerTimeSyncOptions({ getTimestampFromBody: pick }))).toBe(
      false,
    );
    expect(equalServerTimeSyncOptions(both, normalizeServerTimeSyncOptions())).toBe(false);
  });

  it('只读两项各一次，固定安装快照，忽略原选项后续修改', () => {
    let header = 'X-Server-Ms';
    const initialPick = () => 1;
    let pick = initialPick;
    const readName = vi.fn(() => header);
    const readSelector = vi.fn(() => pick);
    const unrelated = vi.fn(() => {
      throw new Error('不应读取其他字段');
    });
    const original = Object.defineProperties(
      {},
      {
        timestampHeader: { get: readName },
        getTimestampFromBody: { get: readSelector },
        other: { get: unrelated },
      },
    );
    const snapshot = normalizeServerTimeSyncOptions(original);
    header = 'X-Other';
    pick = () => 2;

    expect(snapshot.timestampHeader).toBe('x-server-ms');
    expect(snapshot.getTimestampFromBody).toBe(initialPick);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(readName).toHaveBeenCalledTimes(1);
    expect(readSelector).toHaveBeenCalledTimes(1);
    expect(unrelated).not.toHaveBeenCalled();
  });

  it('拒绝非对象、数组和不可读的撤销代理', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const value of [null, [], 1, 'options', () => undefined, revoked.proxy]) {
      expect(() => normalizeServerTimeSyncOptions(value)).toThrow(TypeError);
    }
  });

  it('保留头名禁止配置，包含大小写变体', () => {
    for (const timestampHeader of ['dAtE', 'aGE', 'cOnTeNt-LeNgTh']) {
      expect(() => normalizeServerTimeSyncOptions({ timestampHeader })).toThrow(TypeError);
    }
  });

  it('拒绝非法字段名，不裁剪空格、制表符、冒号或换行', () => {
    for (const timestampHeader of [
      '',
      ' X-Ms',
      'X-Ms ',
      'X\tMs',
      'X:Ms',
      'X-Ms\r',
      'X-Ms\n',
      'X-Ms\r\n',
      'X-毫秒',
      123,
      null,
    ]) {
      expect(() => normalizeServerTimeSyncOptions({ timestampHeader })).toThrow(TypeError);
    }
  });

  it('拒绝非函数正文选择器', () => {
    for (const getTimestampFromBody of [null, {}, false, 1, 'pick']) {
      expect(() => normalizeServerTimeSyncOptions({ getTimestampFromBody })).toThrow(TypeError);
    }
  });

  it.each(['timestampHeader', 'getTimestampFromBody'])('配置属性 %s 访问抛错时转为 TypeError', (name) => {
    const unreadable = Object.defineProperty({}, name, {
      get() {
        throw new Error('配置不可读');
      },
    });
    expect(() => normalizeServerTimeSyncOptions(unreadable)).toThrow(TypeError);
  });
});
