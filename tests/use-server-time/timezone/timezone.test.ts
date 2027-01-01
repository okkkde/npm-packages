import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const currentDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(currentDir, '../../..');
const packageDir = join(repoRoot, 'packages/use-server-time');
const workerPath = join(currentDir, 'timezone-worker.mjs');
const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');

interface SnapshotLike {
  time: number;
  isRelativeAccurate: boolean;
}

interface SampleChannelResult {
  accepted: boolean;
  now: number;
  snapshot: SnapshotLike;
  offset: number;
}

interface ChannelGroup {
  timestamp: SampleChannelResult;
  imfFixdate: SampleChannelResult;
  rfc850: SampleChannelResult;
  asctime: SampleChannelResult;
}

interface DstStepResult {
  tzOffsetBeforeMin: number;
  tzOffsetAfterMin: number;
  nowDeltaMs: number;
  snapshotDeltaMs: number;
  published: number[];
  offsetBefore: number;
  offsetAfter: number;
  accurateBefore: boolean;
  accurateAfter: boolean;
}

interface RuntimeTzStep {
  tz: string;
  observedTimezoneOffsetMin: number;
  nowDeltaMs: number;
  snapshotDeltaMs: number;
  offsetUnchanged: boolean;
  isRelativeAccurate: boolean;
}

interface WorkerPayload {
  tz: string;
  observedJuneOffsetMin: number;
  observedJanOffsetMin: number;
  channels: {
    core: ChannelGroup;
    webAxios: ChannelGroup;
    miniprogramHeader: ChannelGroup;
  };
  newYearBoundary: {
    beforeNewYearLocalYear: number;
    atNewYearLocalYear: number;
    parsedBeforeNewYear: number;
    parsedAtNewYear: number;
  };
  dst: {
    springForward: DstStepResult;
    fallBack: DstStepResult;
  };
  runtimeTzSwitch: RuntimeTzStep[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isSnapshotLike(value: unknown): value is SnapshotLike {
  return isRecord(value) && typeof value['time'] === 'number' && typeof value['isRelativeAccurate'] === 'boolean';
}

function isSampleChannelResult(value: unknown): value is SampleChannelResult {
  return (
    isRecord(value) &&
    typeof value['accepted'] === 'boolean' &&
    typeof value['now'] === 'number' &&
    isSnapshotLike(value['snapshot']) &&
    typeof value['offset'] === 'number'
  );
}

function isChannelGroup(value: unknown): value is ChannelGroup {
  return (
    isRecord(value) &&
    isSampleChannelResult(value['timestamp']) &&
    isSampleChannelResult(value['imfFixdate']) &&
    isSampleChannelResult(value['rfc850']) &&
    isSampleChannelResult(value['asctime'])
  );
}

function isDstStepResult(value: unknown): value is DstStepResult {
  return (
    isRecord(value) &&
    typeof value['tzOffsetBeforeMin'] === 'number' &&
    typeof value['tzOffsetAfterMin'] === 'number' &&
    typeof value['nowDeltaMs'] === 'number' &&
    typeof value['snapshotDeltaMs'] === 'number' &&
    Array.isArray(value['published']) &&
    typeof value['offsetBefore'] === 'number' &&
    typeof value['offsetAfter'] === 'number' &&
    typeof value['accurateBefore'] === 'boolean' &&
    typeof value['accurateAfter'] === 'boolean'
  );
}

function isRuntimeTzStep(value: unknown): value is RuntimeTzStep {
  return (
    isRecord(value) &&
    typeof value['tz'] === 'string' &&
    typeof value['observedTimezoneOffsetMin'] === 'number' &&
    typeof value['nowDeltaMs'] === 'number' &&
    typeof value['snapshotDeltaMs'] === 'number' &&
    typeof value['offsetUnchanged'] === 'boolean' &&
    typeof value['isRelativeAccurate'] === 'boolean'
  );
}

function isWorkerPayload(value: unknown): value is WorkerPayload {
  if (!isRecord(value)) {
    return false;
  }
  const channels = value['channels'];
  const newYearBoundary = value['newYearBoundary'];
  const dst = value['dst'];
  const runtimeTzSwitch = value['runtimeTzSwitch'];
  return (
    typeof value['tz'] === 'string' &&
    typeof value['observedJuneOffsetMin'] === 'number' &&
    typeof value['observedJanOffsetMin'] === 'number' &&
    isRecord(channels) &&
    isChannelGroup(channels['core']) &&
    isChannelGroup(channels['webAxios']) &&
    isChannelGroup(channels['miniprogramHeader']) &&
    isRecord(newYearBoundary) &&
    typeof newYearBoundary['beforeNewYearLocalYear'] === 'number' &&
    typeof newYearBoundary['atNewYearLocalYear'] === 'number' &&
    typeof newYearBoundary['parsedBeforeNewYear'] === 'number' &&
    typeof newYearBoundary['parsedAtNewYear'] === 'number' &&
    isRecord(dst) &&
    isDstStepResult(dst['springForward']) &&
    isDstStepResult(dst['fallBack']) &&
    Array.isArray(runtimeTzSwitch) &&
    runtimeTzSwitch.every(isRuntimeTzStep)
  );
}

describe('4 时区与夏令时独立多进程验证（2.4）', () => {
  let compiledDir = '';
  const resultsByTz = new Map<string, WorkerPayload>();

  beforeAll(() => {
    compiledDir = mkdtempSync(join(tmpdir(), 'use-server-time-tz-'));
    const tempTsConfigPath = join(compiledDir, 'tsconfig.temp.json');
    const tempTsConfig = {
      extends: join(packageDir, 'tsconfig.json'),
      compilerOptions: {
        lib: ['ES2020', 'DOM', 'DOM.Iterable'],
        rootDir: join(packageDir, 'src'),
        outDir: join(compiledDir, 'out'),
        declaration: false,
      },
      include: [join(packageDir, 'src/core/**/*.ts'), join(packageDir, 'src/axios/**/*.ts')],
    };
    writeFileSync(tempTsConfigPath, JSON.stringify(tempTsConfig, null, 2), 'utf8');
    execFileSync(process.execPath, [tscBin, '-p', tempTsConfigPath], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    writeFileSync(join(compiledDir, 'out/package.json'), JSON.stringify({ type: 'module' }), 'utf8');

    const timezones = ['UTC', 'Asia/Shanghai', 'Asia/Kathmandu', 'America/New_York'];
    for (const tz of timezones) {
      const stdout = execFileSync(process.execPath, [workerPath, join(compiledDir, 'out')], {
        cwd: repoRoot,
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      });
      const parsed: unknown = JSON.parse(stdout);
      if (!isWorkerPayload(parsed)) {
        throw new Error(`时区子进程返回结构异常: ${tz}`);
      }
      resultsByTz.set(tz, parsed);
    }
  });

  afterAll(() => {
    if (compiledDir.length > 0) {
      rmSync(compiledDir, { recursive: true, force: true });
    }
  });

  it('4 个独立进程各自处于真实目标时区（含非整点 +05:45 与夏令时双偏移）', () => {
    const utc = resultsByTz.get('UTC');
    const shanghai = resultsByTz.get('Asia/Shanghai');
    const kathmandu = resultsByTz.get('Asia/Kathmandu');
    const newYork = resultsByTz.get('America/New_York');

    expect(utc?.observedJanOffsetMin).toBe(0);
    expect(utc?.observedJuneOffsetMin).toBe(0);

    expect(shanghai?.observedJanOffsetMin).toBe(-480);
    expect(shanghai?.observedJuneOffsetMin).toBe(-480);

    expect(kathmandu?.observedJanOffsetMin).toBe(-345);
    expect(kathmandu?.observedJuneOffsetMin).toBe(-345);

    // 纽约冬令时 UTC-5 (300) 与夏令时 UTC-4 (240)
    expect(newYork?.observedJanOffsetMin).toBe(300);
    expect(newYork?.observedJuneOffsetMin).toBe(240);
  });

  it('三端通道（核心、Web Axios、微信 res.header）在 4 时区下同一毫秒样本与三种日期头结果完全一致', () => {
    const utc = resultsByTz.get('UTC');
    expect(utc).toBeDefined();
    const expectedMs = Date.parse('2026-06-15T12:03:45.000Z');
    const expectedOffset = 225_000;

    for (const tz of ['UTC', 'Asia/Shanghai', 'Asia/Kathmandu', 'America/New_York']) {
      const current = resultsByTz.get(tz);
      expect(current).toBeDefined();
      expect(current?.channels).toEqual(utc?.channels);

      for (const group of [current?.channels.core, current?.channels.webAxios, current?.channels.miniprogramHeader]) {
        expect(group?.timestamp).toEqual({
          accepted: true,
          now: expectedMs,
          snapshot: { time: expectedMs, isRelativeAccurate: true },
          offset: expectedOffset,
        });
        expect(group?.imfFixdate).toEqual(group?.timestamp);
        expect(group?.rfc850).toEqual(group?.timestamp);
        expect(group?.asctime).toEqual(group?.timestamp);
      }
    }
  });

  it('跨年两位年份边界在东西半球时区均严格按 UTC 日历解释', () => {
    const expected1977 = Date.parse('1977-01-01T00:00:00.000Z');
    const expected2077 = Date.parse('2077-01-01T00:00:00.000Z');

    // 先验证各时区当地年份确实处于跨年分裂状态
    expect(resultsByTz.get('UTC')?.newYearBoundary.beforeNewYearLocalYear).toBe(2026);
    expect(resultsByTz.get('Asia/Shanghai')?.newYearBoundary.beforeNewYearLocalYear).toBe(2027);
    expect(resultsByTz.get('Asia/Kathmandu')?.newYearBoundary.beforeNewYearLocalYear).toBe(2027);
    expect(resultsByTz.get('America/New_York')?.newYearBoundary.atNewYearLocalYear).toBe(2026);

    for (const tz of ['UTC', 'Asia/Shanghai', 'Asia/Kathmandu', 'America/New_York']) {
      const boundary = resultsByTz.get(tz)?.newYearBoundary;
      expect(boundary?.parsedBeforeNewYear, `${tz} 跨年前 1 秒应解释为 1977`).toBe(expected1977);
      expect(boundary?.parsedAtNewYear, `${tz} 跨年零点应解释为 2077`).toBe(expected2077);
    }
  });

  it('夏令时春进跳过 1 小时与秋回重复 1 小时期间，实际经过 1 秒严格只推进 1000 毫秒', () => {
    const newYork = resultsByTz.get('America/New_York');
    expect(newYork).toBeDefined();

    // 确认纽约在两个切换点确实发生了夏令时偏移跳变
    expect(newYork?.dst.springForward.tzOffsetBeforeMin).toBe(300);
    expect(newYork?.dst.springForward.tzOffsetAfterMin).toBe(240);
    expect(newYork?.dst.fallBack.tzOffsetBeforeMin).toBe(240);
    expect(newYork?.dst.fallBack.tzOffsetAfterMin).toBe(300);

    for (const tz of ['UTC', 'Asia/Shanghai', 'Asia/Kathmandu', 'America/New_York']) {
      const dst = resultsByTz.get(tz)?.dst;
      expect(dst?.springForward.nowDeltaMs).toBe(1000);
      expect(dst?.springForward.snapshotDeltaMs).toBe(1000);
      expect(dst?.springForward.offsetBefore).toBe(dst?.springForward.offsetAfter);
      expect(dst?.springForward.accurateBefore).toBe(true);
      expect(dst?.springForward.accurateAfter).toBe(true);
      expect(dst?.springForward.published).toEqual([Date.parse('2026-03-08T07:00:00.000Z')]);

      expect(dst?.fallBack.nowDeltaMs).toBe(1000);
      expect(dst?.fallBack.snapshotDeltaMs).toBe(1000);
      expect(dst?.fallBack.offsetBefore).toBe(dst?.fallBack.offsetAfter);
      expect(dst?.fallBack.accurateBefore).toBe(true);
      expect(dst?.fallBack.accurateAfter).toBe(true);
      expect(dst?.fallBack.published).toEqual([Date.parse('2026-11-01T06:00:00.000Z')]);
    }
  });

  it('运行中动态切换时区不改变偏移、可信状态或 1 秒 1000 毫秒推进步长', () => {
    const utcSteps = resultsByTz.get('UTC')?.runtimeTzSwitch;
    expect(utcSteps).toBeDefined();
    expect(utcSteps).toHaveLength(4);

    // 验证运行中确实切换了实际时区偏移
    expect(utcSteps?.map((step) => step.observedTimezoneOffsetMin)).toEqual([0, -480, -345, 240]);

    for (const tz of ['UTC', 'Asia/Shanghai', 'Asia/Kathmandu', 'America/New_York']) {
      const steps = resultsByTz.get(tz)?.runtimeTzSwitch;
      expect(steps).toBeDefined();
      for (const step of steps ?? []) {
        expect(step.nowDeltaMs).toBe(1000);
        expect(step.snapshotDeltaMs).toBe(1000);
        expect(step.offsetUnchanged).toBe(true);
        expect(step.isRelativeAccurate).toBe(true);
      }
    }
  });
});
