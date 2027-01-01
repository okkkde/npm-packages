export const baseTime = Date.parse('2026-10-14T00:00:00.000Z');

export function trackClockResources() {
  const timers = new Set();
  const requests = [];
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  let startedTimers = 0;

  globalThis.setTimeout = (callback, delay, ...args) => {
    const timer = schedule(() => {
      timers.delete(timer);
      callback(...args);
    }, delay);
    timers.add(timer);
    startedTimers += 1;
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    timers.delete(timer);
    cancel(timer);
  };
  globalThis.fetch = async (...args) => {
    requests.push(args);
    throw new Error('兼容夹具不发真实请求');
  };

  return { timers, requests, getStartedTimers: () => startedTimers };
}

export async function openBrowser() {
  const { JSDOM } = await import('jsdom');
  const { window } = new JSDOM('<div id="app"></div>', {
    url: 'https://example.test/app/',
    pretendToBeVisual: true,
  });
  for (const name of ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement']) {
    Object.defineProperty(globalThis, name, { configurable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, 'performance', {
    configurable: true,
    value: { timeOrigin: baseTime, now: () => 0, getEntriesByType: () => [] },
  });
  Date.now = () => baseTime;

  const { document } = window;
  const visibilityListeners = new Set();
  const addListener = document.addEventListener.bind(document);
  const removeListener = document.removeEventListener.bind(document);
  document.addEventListener = (type, listener, options) => {
    if (type === 'visibilitychange') visibilityListeners.add(listener);
    addListener(type, listener, options);
  };
  document.removeEventListener = (type, listener, options) => {
    if (type === 'visibilitychange') visibilityListeners.delete(listener);
    removeListener(type, listener, options);
  };

  const resources = trackClockResources();
  return {
    ...resources,
    visibilityListeners,
    container: document.getElementById('app'),
    close: () => window.close(),
  };
}
