import { watch } from 'vue';
import { useServerTime } from '../../../packages/use-server-time/src/index.js';

type ResumeSnapshot = { now: number; time: number; accurate: boolean; ticks: number };

export type ClockSnapshot = ResumeSnapshot & {
  hidden: boolean;
  hiddenSince: number | undefined;
  backgroundSamples: { now: number; gap: number }[];
  latestTick: ResumeSnapshot | undefined;
  maxGap: number;
  resumes: ResumeSnapshot[];
};

declare global {
  interface Window {
    clockSnapshot: () => ClockSnapshot;
  }
}

// 每次加载从无缓存状态开始；各并存页面使用不同域名隔离存储。
localStorage.clear();
sessionStorage.clear();
const { time, isRelativeAccurate } = useServerTime();
let ticks = 0;
let maxGap = 0;
let lastTick = Date.now();
let lastTickWasHidden = document.hidden;
let hiddenSince = document.hidden ? Date.now() : undefined;
const backgroundSamples: { now: number; gap: number }[] = [];
const resumes: ResumeSnapshot[] = [];
let latestTick: ResumeSnapshot | undefined = undefined;

/** 读取真实时钟和组合函数状态，仅用于断言，不覆盖浏览器时间或定时器。 */
window.clockSnapshot = () => ({
  now: Date.now(),
  time: time.value,
  accurate: isRelativeAccurate.value,
  hidden: document.hidden,
  hiddenSince,
  backgroundSamples: [...backgroundSamples],
  latestTick,
  ticks,
  maxGap,
  resumes: [...resumes],
});

/** 将组合函数状态写入 DOM，便于失败截图与报告排查。 */
const render = (): void => {
  const element = document.querySelector('#clock');
  if (element) {
    element.textContent = JSON.stringify(window.clockSnapshot(), undefined, 2);
  }
};

watch(
  time,
  () => {
    const now = Date.now();
    // 仅记录连续隐藏期间的间隔，排除前台加载和恢复事件造成的间隔。
    if (document.hidden && lastTickWasHidden) {
      backgroundSamples.push({ now, gap: now - lastTick });
    }
    lastTickWasHidden = document.hidden;
    maxGap = Math.max(maxGap, now - lastTick);
    lastTick = now;
    ticks += 1;
    // 精度在真实更新发生时采样，避免随机读取叠加上一帧等待时间。
    latestTick = { now, time: time.value, accurate: isRelativeAccurate.value, ticks };
    render();
  },
  { flush: 'sync' },
);

document.addEventListener('visibilitychange', () => {
  hiddenSince = document.hidden ? Date.now() : undefined;
  // 在事件处理期间记录恢复时刻，不能依靠稍后收到的校时响应补救测试。
  if (!document.hidden) {
    resumes.push({ now: Date.now(), time: time.value, accurate: isRelativeAccurate.value, ticks });
  }
  render();
});

render();
