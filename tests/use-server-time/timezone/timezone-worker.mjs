import { pathToFileURL } from 'node:url';

const bundleRoot = process.argv[2];
if (!bundleRoot) {
  throw new Error('缺少编译产物目录参数');
}

const coreMod = await import(pathToFileURL(`${bundleRoot}/core/index.js`).href);
const axiosMod = await import(pathToFileURL(`${bundleRoot}/axios/index.js`).href);

const { createCoreClockBundle, parseHttpDate } = coreMod;
const { createWebClockBundle } = axiosMod;

function createManualClock(initialWallMs) {
  let wallMs = initialWallMs;
  let monoNow = 1000;
  const origin = initialWallMs - monoNow;
  return {
    referenceClock: {
      wallNow: () => wallMs,
      readMonotonic: () => ({ origin, now: monoNow }),
    },
    advanceMs(delta) {
      wallMs += delta;
      monoNow += delta;
    },
  };
}

function createManualTimers() {
  let nextId = 1;
  const active = new Map();
  return {
    timers: {
      setTimeout(cb, delay) {
        const id = nextId++;
        active.set(id, { cb, delay });
        return id;
      },
      clearTimeout(id) {
        active.delete(id);
      },
    },
    triggerOne() {
      const next = active.entries().next();
      if (next.done) return false;
      const [id, entry] = next.value;
      active.delete(id);
      entry.cb();
      return true;
    },
  };
}

function runSampleChannels() {
  const fixedRefMs = Date.parse('2026-06-15T12:00:00.000Z');
  const sampleTimestampMs = Date.parse('2026-06-15T12:03:45.000Z');
  const headersByFormat = {
    imfFixdate: 'Mon, 15 Jun 2026 12:03:45 GMT',
    rfc850: 'Monday, 15-Jun-26 12:03:45 GMT',
    asctime: 'Mon Jun 15 12:03:45 2026',
  };

  function runChannel(channelName) {
    const out = {};

    // 毫秒样本
    const tsRef = createManualClock(fixedRefMs);
    const tsBundle = createWebClockBundle({ referenceClock: tsRef.referenceClock });
    const tsAccepted = tsBundle.publicClock.syncByTimestamp(sampleTimestampMs);
    out.timestamp = {
      accepted: tsAccepted,
      now: tsBundle.publicClock.now(),
      snapshot: tsBundle.publicClock.getSnapshot(),
      offset: tsBundle.internal.getOffset(),
    };

    // 三种 HTTP Date 头
    for (const [formatName, dateStr] of Object.entries(headersByFormat)) {
      const ref = createManualClock(fixedRefMs);
      if (channelName === 'core') {
        const bundle = createCoreClockBundle({ referenceClock: ref.referenceClock });
        const accepted = bundle.publicClock.syncByHeaders(new Headers({ Date: dateStr }));
        out[formatName] = {
          accepted,
          now: bundle.publicClock.now(),
          snapshot: bundle.publicClock.getSnapshot(),
          offset: bundle.internal.getOffset(),
        };
      } else if (channelName === 'web-axios') {
        const bundle = createWebClockBundle({ referenceClock: ref.referenceClock });
        let capturedFulfilled;
        const client = {
          interceptors: {
            response: {
              use(fn) {
                capturedFulfilled = fn;
                return 0;
              },
              eject() {},
            },
          },
        };
        const unbind = bundle.publicClock.syncByAxios(client);
        capturedFulfilled({ headers: new Headers({ Date: dateStr }) });
        unbind();
        out[formatName] = {
          accepted: bundle.publicClock.getSnapshot().isRelativeAccurate,
          now: bundle.publicClock.now(),
          snapshot: bundle.publicClock.getSnapshot(),
          offset: bundle.internal.getOffset(),
        };
      } else {
        // 微信端 res.header 普通对象
        const bundle = createCoreClockBundle({ referenceClock: ref.referenceClock });
        const accepted = bundle.publicClock.syncByHeaders({ Date: dateStr });
        out[formatName] = {
          accepted,
          now: bundle.publicClock.now(),
          snapshot: bundle.publicClock.getSnapshot(),
          offset: bundle.internal.getOffset(),
        };
      }
    }
    return out;
  }

  return {
    core: runChannel('core'),
    webAxios: runChannel('web-axios'),
    miniprogramHeader: runChannel('miniprogram-header'),
  };
}

function runNewYearTwoDigitBoundary() {
  const beforeNewYearUtc = Date.parse('2026-12-31T23:59:59.000Z');
  const atNewYearUtc = Date.parse('2027-01-01T00:00:00.000Z');
  const boundaryHeader = 'Saturday, 01-Jan-77 00:00:00 GMT';

  return {
    beforeNewYearLocalYear: new Date(beforeNewYearUtc).getFullYear(),
    atNewYearLocalYear: new Date(atNewYearUtc).getFullYear(),
    parsedBeforeNewYear: parseHttpDate(boundaryHeader, beforeNewYearUtc),
    parsedAtNewYear: parseHttpDate(boundaryHeader, atNewYearUtc),
  };
}

function runDstTransitions() {
  // 2026 年 America/New_York 夏令时切换点：
  // 春进（跳过 1 小时）：2026-03-08T06:59:59.000Z -> 2026-03-08T07:00:00.000Z
  // 秋回（重复 1 小时）：2026-11-01T05:59:59.000Z -> 2026-11-01T06:00:00.000Z
  function runPoint(utcBeforeIso, serverIso) {
    const startMs = Date.parse(utcBeforeIso);
    const serverMs = Date.parse(serverIso);
    const manualClock = createManualClock(startMs);
    const manualTimers = createManualTimers();
    const { publicClock, internal } = createCoreClockBundle({
      referenceClock: manualClock.referenceClock,
      timers: manualTimers.timers,
    });

    publicClock.syncByTimestamp(serverMs);
    const offsetBefore = internal.getOffset();
    const published = [];
    const unsub = publicClock.subscribe(() => {
      published.push(publicClock.getSnapshot().time);
    });
    const beforeNow = publicClock.now();
    const beforeSnap = publicClock.getSnapshot();

    manualClock.advanceMs(1000);
    manualTimers.triggerOne();

    const afterNow = publicClock.now();
    const afterSnap = publicClock.getSnapshot();
    const offsetAfter = internal.getOffset();
    unsub();

    return {
      tzOffsetBeforeMin: new Date(startMs).getTimezoneOffset(),
      tzOffsetAfterMin: new Date(startMs + 1000).getTimezoneOffset(),
      nowDeltaMs: afterNow - beforeNow,
      snapshotDeltaMs: afterSnap.time - beforeSnap.time,
      published,
      offsetBefore,
      offsetAfter,
      accurateBefore: beforeSnap.isRelativeAccurate,
      accurateAfter: afterSnap.isRelativeAccurate,
    };
  }

  return {
    springForward: runPoint('2026-03-08T06:59:59.000Z', '2026-03-08T06:59:59.000Z'),
    fallBack: runPoint('2026-11-01T05:59:59.000Z', '2026-11-01T05:59:59.000Z'),
  };
}

function runRuntimeTzSwitch() {
  const startMs = Date.parse('2026-06-15T12:00:00.000Z');
  const serverMs = Date.parse('2026-06-15T12:01:30.000Z');
  const manualClock = createManualClock(startMs);
  const manualTimers = createManualTimers();
  const { publicClock, internal } = createCoreClockBundle({
    referenceClock: manualClock.referenceClock,
    timers: manualTimers.timers,
  });

  publicClock.syncByTimestamp(serverMs);
  const unsub = publicClock.subscribe(() => {});
  const initialOffset = internal.getOffset();
  const steps = [];

  for (const tz of ['UTC', 'Asia/Shanghai', 'Asia/Kathmandu', 'America/New_York']) {
    process.env.TZ = tz;
    const beforeNow = publicClock.now();
    const beforeSnap = publicClock.getSnapshot();
    manualClock.advanceMs(1000);
    manualTimers.triggerOne();
    const afterNow = publicClock.now();
    const afterSnap = publicClock.getSnapshot();
    steps.push({
      tz,
      observedTimezoneOffsetMin: new Date(startMs).getTimezoneOffset(),
      nowDeltaMs: afterNow - beforeNow,
      snapshotDeltaMs: afterSnap.time - beforeSnap.time,
      offsetUnchanged: internal.getOffset() === initialOffset,
      isRelativeAccurate: afterSnap.isRelativeAccurate,
    });
  }

  unsub();
  return steps;
}

const payload = {
  tz: process.env.TZ ?? '',
  observedJuneOffsetMin: new Date('2026-06-15T12:00:00.000Z').getTimezoneOffset(),
  observedJanOffsetMin: new Date('2026-01-15T12:00:00.000Z').getTimezoneOffset(),
  channels: runSampleChannels(),
  newYearBoundary: runNewYearTwoDigitBoundary(),
  dst: runDstTransitions(),
  runtimeTzSwitch: runRuntimeTzSwitch(),
};

process.stdout.write(JSON.stringify(payload));
