import { describe, expect, it } from 'vitest';
import { normalizeHttpOrigin } from '../../../packages/use-server-time/src/core/index.js';

describe('A14 仅归并可辨认的 HTTP 来源', () => {
  it.each([
    ['HTTP://Api.Example:080/a?token=not-retained#b', 'http://api.example'],
    ['https://api.example:00443', 'https://api.example'],
    ['https://api.example:8443/', 'https://api.example:8443'],
    ['http://192.0.2.10:80', 'http://192.0.2.10'],
    ['https://[2001:0DB8::a]/', 'https://[2001:db8:0:0:0:0:0:a]'],
    ['https://[::ffff:192.0.2.10]', 'https://[0:0:0:0:0:ffff:c000:20a]'],
  ])('规范绝对来源 %s', (input, expected) => {
    expect(normalizeHttpOrigin(input)).toBe(expected);
  });

  it.each([
    '/relative',
    '//api.example',
    'https://user:password@api.example',
    'https://@api.example',
    'https://api%2eexample',
    'https://api.example:65536',
    'https://api.example\\elsewhere',
    'https://192.000.2.10',
    'https://[2001:::a]',
    'https://[1:2:3:4:5:6:7:8::]',
    'ftp://api.example',
  ])('归属不可靠时仅单次 %s', (input) => {
    expect(normalizeHttpOrigin(input)).toBeUndefined();
  });

  it('不读取未知对象的访问器或强制转换', () => {
    const hostile = {
      toString() {
        throw new Error('来源规范化不应执行外部代码');
      },
    };
    expect(normalizeHttpOrigin(hostile)).toBeUndefined();
  });
});
