import { describe, expect, it } from 'vitest';
import { extendDateWindow } from '../../../packages/use-server-time/src/core/sampling.js';
import type { DateWindow } from '../../../packages/use-server-time/src/core/sampling.js';

function interval(window: DateWindow | undefined): [number, number, number, boolean] {
  if (window === undefined) throw new Error('应存在可行区间');
  return [window.lower, window.upper, window.offsetMs, window.narrowed];
}

describe('日期约束的数值边界', () => {
  it('A2 有界窗口由 [−899,120) 收窄为 [80,120)', () => {
    const first = extendDateWindow(undefined, 0, 899, 880);
    expect(interval(first)).toEqual([-899, 120, -899, false]);
    expect(interval(extendDateWindow(first, 1000, 920, 901))).toEqual([80, 120, 100, true]);
  });

  it('A3 仅接收相位由 [−899,101) 收窄为 [80,101)', () => {
    const first = extendDateWindow(undefined, 0, 899, undefined);
    expect(interval(first)).toEqual([-899, 101, -899, false]);
    expect(interval(extendDateWindow(first, 1000, 920, undefined))).toEqual([80, 101, 90.5, true]);
  });

  it('A4 抖动算例的条件相位窄至 [−1001,−999)', () => {
    const first = extendDateWindow(undefined, 0, 1999, undefined);
    expect(interval(first)).toEqual([-1999, -999, -1999, false]);
    expect(interval(extendDateWindow(first, 1000, 2001, undefined))).toEqual([-1001, -999, -1000, true]);
  });

  it('A5 同秒保持原偏移，跨秒但宽 1100 时投影到下界', () => {
    const first = extendDateWindow(undefined, 0, 200, 0);
    expect(interval(extendDateWindow(first, 0, 600, 500))).toEqual([-200, 500, -200, false]);
    expect(interval(extendDateWindow(first, 1000, 1100, 1000))).toEqual([-100, 1000, -100, false]);
  });

  it('A6 第三份同秒补约束从 [−800,200) 缩到 [−800,−790)', () => {
    const first = extendDateWindow(undefined, 0, 900, 800);
    const second = extendDateWindow(first, 1000, 1800, 1700);
    expect(interval(second)).toEqual([-800, 200, -800, false]);
    expect(interval(extendDateWindow(second, 1000, 2795, 2790))).toEqual([-800, -790, -795, true]);
  });

  it('A7 等宽、空交和相同观察点均不改变旧估值', () => {
    const first = extendDateWindow(undefined, 0, 899, 880);
    expect(interval(extendDateWindow(first, 1000, 1899, 1880))).toEqual([-899, 120, -899, false]);
    const second = extendDateWindow(first, 1000, 920, 901);
    expect(extendDateWindow(second, 3000, 940, 930)).toBeUndefined();
    expect(extendDateWindow(second, 1000, 920, 901)).toBeUndefined();
    expect(interval(second)).toEqual([80, 120, 100, true]);
    expect(interval(extendDateWindow(second, 1000, 1915, 1910))).toEqual([80, 90, 85, true]);
  });

  it('开上界在最邻近浮点数之间仍选取可表示的窗内偏移', () => {
    const limit = 8_640_000_000_000_000;
    const first = extendDateWindow(undefined, limit - 1000, 0, 0);
    expect(interval(first)).toEqual([limit - 1000, limit, limit - 1000, false]);
    expect(interval(extendDateWindow(first, limit, 1, 0))).toEqual([limit - 1, limit, limit - 1, true]);
  });
});
