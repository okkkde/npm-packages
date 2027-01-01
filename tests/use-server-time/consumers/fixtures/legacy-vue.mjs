import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as waitForHostTimers } from 'node:timers/promises';
import { baseTime, openBrowser, trackClockResources } from './legacy-browser.mjs';

async function verifySsr() {
  assert.equal(typeof window, 'undefined');
  assert.equal(typeof document, 'undefined');
  const { requests, getStartedTimers } = trackClockResources();
  const { createSSRApp, h } = await import('vue');
  const { renderToString } = await import('@vue/server-renderer');
  const root = await import('@okkkde/use-server-time');
  const vue = await import('@okkkde/use-server-time/vue');
  const require = createRequire(import.meta.url);
  assert.equal(root.serverTime, vue.serverTime);
  assert.equal(require('@okkkde/use-server-time').serverTime, require('@okkkde/use-server-time/vue').serverTime);

  const states = [];
  const render = (useServerTime) =>
    renderToString(
      createSSRApp({
        setup() {
          const state = useServerTime();
          assert.equal('syncByAxiosResponse' in state, false);
          const { time, isRelativeAccurate, stop } = state;
          states.push({ time, isRelativeAccurate });
          stop();
          return () => h('span', `${time.value}:${isRelativeAccurate.value}`);
        },
      }),
    );

  assert.equal(await render(root.useServerTime), '<span>0:false</span>');
  assert.equal(await render(vue.useServerTime), '<span>0:false</span>');
  assert.notEqual(states[0].time, states[1].time);
  assert.notEqual(states[0].isRelativeAccurate, states[1].isRelativeAccurate);
  assert.equal(root.serverTime.getSnapshot().isRelativeAccurate, false);
  assert.equal(requests.length, 0);
  assert.equal(getStartedTimers(), 0);
}

async function verifyLifecycle() {
  const { container, close, requests, timers, visibilityListeners } = await openBrowser();
  try {
    const { createApp, h, nextTick } = await import('vue');
    const { serverTime, useServerTime } = await import('@okkkde/use-server-time/vue');
    const idleState = useServerTime();
    assert.equal('syncByAxiosResponse' in idleState, false);
    const { stop } = idleState;
    const syncResponse = (response) => {
      try {
        serverTime.syncByHeaders(response.headers);
      } catch {
        // 业务响应仍需原样返回。
      }
      return response;
    };
    const unreadable = {
      get headers() {
        throw new Error('读取响应头失败');
      },
    };
    assert.equal(syncResponse(unreadable), unreadable);
    assert.equal(serverTime.getSnapshot().isRelativeAccurate, false);
    const response = { headers: { date: new Date(baseTime + 30_000).toUTCString() } };
    assert.equal(syncResponse(response), response);
    stop();
    assert.equal(timers.size, 0, '只取 stop 和单次手动校时不启表');
    assert.equal(visibilityListeners.size, 0, '只取 stop 和单次手动校时不激活浏览器适配');

    const app = createApp({
      setup() {
        const { time, isRelativeAccurate } = useServerTime();
        return () => h('span', `${time.value}:${isRelativeAccurate.value}`);
      },
    });
    app.mount(container);
    await nextTick();
    assert.equal(container.textContent, `${baseTime + 30_000}:true`);
    assert.equal(timers.size, 1);
    assert.equal(visibilityListeners.size, 1);
    assert.equal(requests.length, 0, '先校时再挂载应跳过首次 HEAD');
    assert.equal(serverTime.syncByTimestamp(baseTime + 45_000), true);
    await nextTick();
    assert.equal(container.textContent, `${baseTime + 45_000}:true`);
    // JSDOM 用宿主定时器排队派发 storage 事件，卸载前先让已排队的事件执行。
    await waitForHostTimers(0);
    assert.equal(timers.size, 1, '卸载前只保留包内时钟');
    assert.equal(visibilityListeners.size, 1, '卸载前仍有一个可见性监听');

    app.unmount();
    assert.equal(timers.size, 0, 'Vue 3.0 组件卸载释放时钟');
    assert.equal(visibilityListeners.size, 0);

    const standalone = useServerTime();
    assert.equal(standalone.time.value, baseTime + 45_000);
    assert.equal(timers.size, 1);
    standalone.stop();
    void standalone.isRelativeAccurate.value;
    assert.equal(timers.size, 0, '独立调用 stop 后读引用不会重新启表');
    assert.equal(visibilityListeners.size, 0);
  } finally {
    close();
  }
}

const [mode] = process.argv.slice(2);
assert.ok(mode === 'ssr' || mode === 'browser');
await (mode === 'ssr' ? verifySsr() : verifyLifecycle());
console.log(`[vue@${createRequire(import.meta.url)('vue').version}] ${mode} OK`);
