import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as waitForHostTimers } from 'node:timers/promises';
import { baseTime, openBrowser, trackClockResources } from './legacy-browser.mjs';

async function verifySsr() {
  assert.equal(typeof window, 'undefined');
  assert.equal(typeof document, 'undefined');
  const { requests, getStartedTimers } = trackClockResources();
  const { createElement } = await import('react');
  const { renderToString } = await import('react-dom/server');
  const { useServerTime } = await import('@okkkde/use-server-time/react');
  const snapshots = [];

  function ClockView() {
    const snapshot = useServerTime();
    snapshots.push(snapshot);
    return createElement('span', null, `${snapshot.time}:${snapshot.isRelativeAccurate}`);
  }

  assert.equal(renderToString(createElement(ClockView)), '<span>0:false</span>');
  assert.equal(renderToString(createElement(ClockView)), '<span>0:false</span>');
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0], snapshots[1]);
  assert.equal(Object.isFrozen(snapshots[0]), true);
  assert.equal(requests.length, 0);
  assert.equal(getStartedTimers(), 0);
}

async function verifyStrictMode() {
  const { container, close, requests, timers, visibilityListeners } = await openBrowser();
  try {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    window.sessionStorage.setItem('useServerTime.clockOffset', '60000');
    await waitForHostTimers(0);
    const { createElement, StrictMode, useEffect, act } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { serverTime, useServerTime } = await import('@okkkde/use-server-time/react');
    const lifecycle = [];
    const snapshots = [];
    const root = createRoot(container);

    function ClockView() {
      const snapshot = useServerTime();
      snapshots.push(snapshot);
      useEffect(() => {
        lifecycle.push('mount');
        return () => lifecycle.push('cleanup');
      }, []);
      return createElement('span', null, `${snapshot.time}:${snapshot.isRelativeAccurate}`);
    }

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(ClockView)));
    });
    assert.deepEqual(lifecycle, ['mount', 'cleanup', 'mount']);
    assert.equal(container.textContent, `${baseTime + 60_000}:false`, '提交后必须读到会话偏移');
    assert.equal(requests.length, 1, '严格模式重挂只发一次初始 HEAD');
    assert.equal(requests[0][1].method, 'HEAD');
    assert.equal(timers.size, 1);
    assert.equal(visibilityListeners.size, 1);

    await act(async () => {
      assert.equal(serverTime.syncByTimestamp(baseTime + 30_000), true);
    });
    await waitForHostTimers(0);
    assert.equal(container.textContent, `${baseTime + 30_000}:true`);
    const renderCount = snapshots.length;
    const snapshot = snapshots.at(-1);
    await act(async () => {
      assert.equal(serverTime.syncByTimestamp(baseTime + 30_000), true);
    });
    assert.equal(snapshots.length, renderCount, '相同快照不得触发重渲染');
    assert.equal(serverTime.getSnapshot(), snapshot);

    const releaseCore = serverTime.subscribe(() => {});
    await act(async () => {
      root.unmount();
    });
    assert.deepEqual(lifecycle, ['mount', 'cleanup', 'mount', 'cleanup']);
    assert.equal(visibilityListeners.size, 0);
    assert.equal(timers.size, 1, '卸载后保留独立核心订阅的时钟');
    releaseCore();
    assert.equal(timers.size, 0);
  } finally {
    close();
  }
}

const [mode] = process.argv.slice(2);
assert.ok(mode === 'ssr' || mode === 'browser');
await (mode === 'ssr' ? verifySsr() : verifyStrictMode());
console.log(`[react@${createRequire(import.meta.url)('react').version}] ${mode} OK`);
