import { describe, expect, it, vi } from 'vitest';
import { createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { getCoreClockInternal } from '../../../packages/use-server-time/src/core/index.js';
import { serverTime, syncByAxiosResponse, useServerTime } from '../../../packages/use-server-time/src/vue.js';

describe('Vue 3 无浏览器环境真实 SSR 隔离验证（task 3.3）', () => {
  it('连续两次 renderToString 零共享状态、零定时器、零请求与零残留资源', async () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const readTime = vi.spyOn(serverTime, 'now');
    const readSnapshot = vi.spyOn(serverTime, 'getSnapshot');

    const observedRefs: Array<{ timeRef: unknown; accurateRef: unknown }> = [];
    const SsrClock = defineComponent({
      setup() {
        const { time, isRelativeAccurate, syncByAxiosResponse: localSync, stop } = useServerTime();
        observedRefs.push({ timeRef: time, accurateRef: isRelativeAccurate });
        // 故意尝试在第一次渲染修改返回引用及调用兼容方法，验证不污染第二次渲染与默认实例
        localSync({ headers: { date: new Date('2026-10-14T00:01:00.000Z').toUTCString() } });
        const rendered = `${time.value}:${String(isRelativeAccurate.value)}`;
        time.value = 123456;
        isRelativeAccurate.value = true;
        stop();
        return () => h('span', rendered);
      },
    });

    try {
      const html1 = await renderToString(createSSRApp(SsrClock));
      const html2 = await renderToString(createSSRApp(SsrClock));

      expect(html1).toBe('<span>0:false</span>');
      expect(html2).toBe('<span>0:false</span>');
      expect(observedRefs).toHaveLength(2);
      expect(observedRefs[0]?.timeRef).not.toBe(observedRefs[1]?.timeRef);
      expect(observedRefs[0]?.accurateRef).not.toBe(observedRefs[1]?.accurateRef);

      const internal = getCoreClockInternal(serverTime);
      expect(internal?.hasLiveCalibration()).toBe(false);
      expect(internal?.getSubscriberCount()).toBe(0);
      expect(internal?.hasActiveTimer()).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();

      expect(readTime).not.toHaveBeenCalled();
      expect(readSnapshot).not.toHaveBeenCalled();
      expect(typeof syncByAxiosResponse).toBe('function');
    } finally {
      readTime.mockRestore();
      readSnapshot.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
