import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { getCoreClockInternal } from '../../../packages/use-server-time/src/core/index.js';
import { serverTime, useServerTime } from '../../../packages/use-server-time/src/react.js';
import type { ServerTimeSnapshot } from '../../../packages/use-server-time/src/react.js';

describe('React 19 无浏览器环境 SSR 稳定占位验证（task 3.4）', () => {
  it('连续两次 renderToString 返回相同稳定占位引用，无定时器与请求副作用', () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const readTime = vi.spyOn(serverTime, 'now');
    const readSnapshot = vi.spyOn(serverTime, 'getSnapshot');

    const captured: ServerTimeSnapshot[] = [];
    function SsrClock() {
      const snap = useServerTime();
      captured.push(snap);
      return createElement('span', null, `${snap.time}:${String(snap.isRelativeAccurate)}`);
    }

    try {
      const html1 = renderToString(createElement(SsrClock));
      const html2 = renderToString(createElement(SsrClock));

      expect(html1).toBe('<span>0:false</span>');
      expect(html2).toBe('<span>0:false</span>');
      expect(captured).toHaveLength(2);
      expect(captured[0]).toBe(captured[1]);
      expect(Object.isFrozen(captured[0])).toBe(true);

      const internal = getCoreClockInternal(serverTime);
      expect(internal?.hasLiveCalibration()).toBe(false);
      expect(readTime).not.toHaveBeenCalled();
      expect(readSnapshot).not.toHaveBeenCalled();
      expect(internal?.getSubscriberCount()).toBe(0);
      expect(internal?.hasActiveTimer()).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      readTime.mockRestore();
      readSnapshot.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
