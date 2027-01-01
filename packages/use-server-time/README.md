# @okkkde/use-server-time

服务器时间估算工具，支持原生微信小程序、Vue 3 与 React 18/19。应用接入请求校时后，各平台按相同规则估算 UTC Unix 毫秒时间戳。

> [!IMPORTANT]
> 本包仅提供客户端时间估算，最终业务时间校验与资格判定必须以服务端为准。HTTP `Date` 头仅有整秒精度；即使已采纳实时样本，也不承诺毫秒级准确。页面恢复后重新追时与校时偏差是不同事项；有可信毫秒时间源时可用 `syncByTimestamp(ms)`。

## 安装与依赖

以下命令适用于包含本文接口的版本发布后。升级前请先阅读下方的迁移说明。

```sh
pnpm add @okkkde/use-server-time
```

- **可选同伴依赖（Optional Peer Dependencies）**：`vue` `^3.0.0`、`react` `^18.0.0 || ^19.0.0`，按实际使用的框架按需安装。
- **零 Axios 运行时依赖**：`syncByAxios(client)` 使用本地结构化类型接收业务方已创建的 Axios 实例，不捆绑也不依赖 `axios`。
- **无 `/core` 子路径**：核心模块仅供包内复用，仅公开下方四个入口，运行时与 TypeScript 类型均拒绝 `/core` 及内部路径。

## 公开入口与 API

| 入口                                                                                | 运行时导出                         | 说明                                                                    |
| ----------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| `@okkkde/use-server-time`（`.`）                                                    | `serverTime`、`useServerTime`      | Vue 3 入口（与 `/vue` 等价，同制式共享同一默认 `serverTime` 实例）      |
| `@okkkde/use-server-time/vue`                                                       | `serverTime`、`useServerTime`      | Vue 3 显式入口                                                          |
| `@okkkde/use-server-time/react`                                                     | `serverTime`、`useServerTime`      | React 18/19 入口（同制式与 `.`、`/vue` 共享同一默认 `serverTime` 实例） |
| `@okkkde/use-server-time`（微信构建后包根） / `@okkkde/use-server-time/miniprogram` | `serverTime`、`serverTimeBehavior` | 自包含的原生微信小程序产物，零框架/Axios/浏览器依赖                     |

同一模块制式的 Web 入口共享默认时钟。ESM、CommonJS 和不同进程各自维护状态。调用方应通过各自的解绑函数释放订阅及请求绑定。真实 Axios 支持枚举拦截器，解绑时会核验回调身份；仅提供 `use`/`eject` 的兼容宿主应在重置或复用编号前先解绑。宿主枚举或移除失败时，旧回调会失效，但可能仍物理留在宿主中。扩展宿主自定义 `forEach` 若在最后一次同步访问命中后、返回前静默清空拦截器，本包无法可靠检测；建议先解绑再清空。本包显式末次解绑仍会核验身份。

### 方法说明

下表中 `ServerTimeSnapshot` 为 `Readonly<{ time: number; isRelativeAccurate: boolean }>`。

| 方法 / 成员                                                                              | 适用范围             | 语义与返回值                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serverTime.now(): number`                                                               | 全部                 | 返回当前估算的 UTC Unix 毫秒值，无订阅通知、不启动计时器                                                                                                                                           |
| `serverTime.getSnapshot(): ServerTimeSnapshot`                                           | 全部                 | 返回冻结的最近发布快照；内容未变时保持对象引用稳定                                                                                                                                                 |
| `serverTime.subscribe(listener: () => void): () => void`                                 | 全部                 | 订阅变化，返回独立幂等释放函数；首次订阅立即追时，末次退订停表                                                                                                                                     |
| `serverTime.syncByTimestamp(ms: number): boolean`                                        | 全部                 | 使用毫秒时间戳校时（有限正数且不超过 `8640000000000000`，允许零偏移与同值采纳）；成功返回 `true`，拒绝返回 `false`                                                                                 |
| `serverTime.syncByHeaders(headers: unknown): boolean`                                    | 全部                 | 按 RFC 9110 严格解析 HTTP `Date` 响应头校时（拒绝声明长度超过 512 KiB 的响应、闰秒、溢出日期与重复头）；成功返回 `true`，拒绝返回 `false`                                                          |
| `serverTime.syncByAxios(client: AxiosLike, options?: ServerTimeSyncOptions): () => void` | Web 默认时钟         | 在业务方 Axios 实例的响应拦截器上监听成功响应（基于 `WeakMap` 管理）；返回幂等解绑函数                                                                                                             |
| `useServerTime()`                                                                        | Vue 3 / React 18、19 | Vue 返回 `{ time, isRelativeAccurate, stop }`（首次读取引用才激活浏览器监听，仅取 `stop` 不激活，作用域退出或调用 `stop()` 释放）；React 基于 `useSyncExternalStore` 返回只读 `ServerTimeSnapshot` |
| `serverTime.syncByWxRequest(options?: ServerTimeSyncOptions): (() => void) \| undefined` | 微信小程序           | 可选的运行时包装 `wx.request`，按配置监听响应头或最终成功响应；可安全安装时返回独立解绑函数，否则返回 `undefined`                                                                                  |
| `serverTime.bindPages(): (() => void) \| undefined`                                      | 微信小程序           | 无参数启用全应用页面自动更新（需基础库 `>= 3.5.5`）；成功返回解绑函数，不支持或安装失败时向调试面板输出去重 `console.warn` 并返回 `undefined`                                                      |
| `serverTimeBehavior`                                                                     | 微信小程序           | 原生 `Page` 使用的 `Behavior`，通过 `pageLifetimes.show/hide` 与 `lifetimes.detached` 按页面实例隔离订阅（需基础库 `>= 2.9.2`）                                                                    |

## 请求校时配置

四个入口均提供纯类型 `ServerTimeSyncOptions`。推荐只在客户端绑定一次。Vue 和 React 在将响应拆成业务数据之前安装，微信在首次业务请求前安装。绑定本身不发请求、不启表。下表每行是独立方案，`pick` 见下方。

| 配置   | 网页                                                             | 微信                                                         | 尝试顺序             |
| ------ | ---------------------------------------------------------------- | ------------------------------------------------------------ | -------------------- |
| 省略   | `serverTime.syncByAxios(client)`                                 | `serverTime.syncByWxRequest()`                               | Date                 |
| 仅头   | `serverTime.syncByAxios(client, { timestampHeader })`            | `serverTime.syncByWxRequest({ timestampHeader })`            | 毫秒头 → Date        |
| 仅正文 | `serverTime.syncByAxios(client, { getTimestampFromBody: pick })` | `serverTime.syncByWxRequest({ getTimestampFromBody: pick })` | 正文 → Date          |
| 两者   | `serverTime.syncByAxios(client, options)`                        | `serverTime.syncByWxRequest(options)`                        | 毫秒头 → 正文 → Date |

```ts
// time-options.ts。React 可从 /react 导入类型，微信按下文映射包根。
import type { ServerTimeSyncOptions } from '@okkkde/use-server-time';

const timestampHeader = 'X-Server-Ms';

function readMs(row: unknown): number | undefined {
  if (typeof row !== 'object' || row === null || !('ms' in row)) return;
  const ms = row.ms;
  return typeof ms === 'number' ? ms : undefined;
}

// 按业务约定读取 data.meta.ms、data.rows[0].ms 或 data[0].ms
function pick(data: unknown): number | undefined {
  if (typeof data !== 'object' || data === null) return;
  if ('meta' in data) return readMs(data.meta);
  const rows: unknown = 'rows' in data ? data.rows : data;
  if (!Array.isArray(rows)) return;
  const first: unknown = rows[0];
  return readMs(first);
}

export const options: ServerTimeSyncOptions = { timestampHeader, getTimestampFromBody: pick };
```

### 何时回退

两个字段只读、可选。每个微信任务或同一有效绑定内的同一 Axios 响应对象最多采纳一次。选定候选后若因时序或质量被拒，不再尝试下一项。同代重放不会重试，解绑重装后按新绑定处理。不要再对同一响应手动校时。

1. `timestampHeader?: string` 指定唯一毫秒头，名称忽略大小写。只收不超过 `8640000000000000` 的正安全整数或相同范围的十进制纯数字串（可带首尾空格或水平制表符）。有效时不读正文。缺失、可见重复（即使同值）、数组、拼接多值、带符号或指数的字符串、小数等非法值及单字段读取异常均可回退。宿主已抹去的重复无法识别。
2. `getTimestampFromBody?: (data: unknown) => number | undefined` 只接收当前可见的 `res.data`，包括 Axios 此前转换的结果。即使没有头也可同步调用，最多一次。只接受同范围的数值，读取或调用抛错、字符串、异步结果等都回退。两种毫秒值均须由业务确保单位为 Unix 毫秒，包不会推断秒或解析业务字符串。
3. 最后尝试同一响应的唯一有效 HTTP `Date`。没有候选时不校时。

**整份拒绝**。自动校时发现已知缓存、可见的任意 `Age`（含 `0`）、年龄探测或头容器、键、长度读取异常、数组形式的长度头，或任一可解析的 `Content-Length` 超过 524288 字节，就跳过整个响应，不读正文。长度缺失或恰好等于上限可继续。跨域时请让服务端返回 `Access-Control-Expose-Headers: Date, X-Server-Ms, Age`，按实际头名替换。看不到 `Age` 不能证明响应新鲜。

### 重复绑定与解绑

省略、`undefined` 和 `{}` 等价。绑定时固定两个字段，之后修改原对象无效。同一时钟的同一 Axios 响应管理器或同一微信包装，头名忽略大小写、选择器引用相同才共享。每次成功绑定都返回独立、可重复调用的解绑函数。换配置前先释放全部句柄。末次解绑使旧回调失效，不取消业务请求，不清除已发布的时间及保护。

安装中或已绑定时传入不同配置（包括新闭包或改为无参），两端都同步抛出 `TypeError`，原绑定和计数不变。非对象、数组、配置读取异常、非函数选择器和非法头名也会在注册前抛出 `TypeError`。头名必须是非空 HTTP 字段名记号，不能含空白、冒号或换行，不能用 `Date`、`Age`、`Content-Length`。Axios 客户端或注册编号无效同样抛出 `TypeError`，注册异常原样抛出。只监听 Axios 成功响应，原响应和拒绝原因原样透传。

### 多次采样与误差

- 第一份 `Date` 直接按整秒和观察时刻估算偏移，单是截断就可能慢近一秒，另有传输延迟。若响应新鲜、日期向下取整且钟差稳定，同一来源后续响应跨秒并将可行区间实际缩窄到不足一秒时，可取交集中点。倒序或交集为空的样本会被丢弃。只复用已有请求，不为采样加请求或定时器。
- 按协议、主机、有效端口、通道、绑定或激活周期、参考时钟及是否已知发送起点分开估算。来源不明只作单次估值。请只绑定可信、时钟一致的后端，同一域名背后多机偏差也会影响结果。
- 微信和网页图标请求从发出到观察须小于 1000 毫秒。所有自动路径从观察到提交前也须独立小于 1000 毫秒。两段都不能为负，首份也适用。慢网可能始终无法校准。Axios 和 Service Worker 消息只知接收点，不能识别全部迟回。即使延迟近似固定，Axios 跨秒也只能估算扣除共同延迟的偏移，区间再窄也不能保证真实误差。
- 采样窗口和保护期固定为 30 秒。显式毫秒校准优先，可随时再校准。已知起点的毫秒值或已收窄的有界日期只接受条件误差上界更小的自动结果。仅知接收点的毫秒值是临时估算，不能覆盖上述结果或已收窄的接收相位。临时值只允许同一可识别来源提高毫秒偏移下界，也可由有起点的毫秒或收窄的日期纠偏。单次日期（含手动传头）不能覆盖这些受保护结果。
- 显式和有起点的毫秒从各次采纳的观察点计期，日期窗口和临时毫秒各自从首份观察点计期，收窄或临时值更新不续期。到期不清除走时和可信标记，回退须等观察点及已知发送点均达到截止的新样本。`isRelativeAccurate` 仅表示本次运行已有有效实时校准，临时估值也可为真。仅恢复会话偏移不会将其设为真。

## 使用示例

下面的请求模块只在浏览器中加载。Vue 与 React 的服务端渲染（SSR）期间不要绑定请求或将请求数据写入共享时钟。

### Vue 3

```ts
// request.ts：在将响应解包为业务数据的拦截器之前绑定
import axios from 'axios';
import { serverTime } from '@okkkde/use-server-time';

import { options } from './time-options.js';

export const client = axios.create({ baseURL: '/api' });
export const unbindServerTime = serverTime.syncByAxios(client, options);
// 仅在客户端退役时调用 unbindServerTime()
```

```vue
<script setup lang="ts">
import { useServerTime } from '@okkkde/use-server-time';

const { time, isRelativeAccurate } = useServerTime();
</script>

<template>
  <span>{{ isRelativeAccurate ? time : '等待校时' }}</span>
</template>
```

- 浏览器首次激活前已有有效实时校时，且首次激活批次内该样本仍有效时，可省略首次图标 HEAD；页面恢复可再次触发校时。
- **服务端渲染（Server-Side Rendering, SSR）**：缺少 `window` 或 `document` 时，每次调用 `useServerTime()` 都会返回独立的静态 `ref(0)`、`ref(false)` 和无副作用的 `stop`。客户端挂载后再读取实时值可以保持首帧占位。服务端需要读取本机时间时可使用 `Date.now()`。

### React 18 / 19

```ts
// request.ts
import axios from 'axios';
import { serverTime } from '@okkkde/use-server-time/react';

import { options } from './time-options.js';

export const client = axios.create({ baseURL: '/api' });
export const unbindServerTime = serverTime.syncByAxios(client, options);
// 仅在客户端退役时调用 unbindServerTime()
```

```tsx
import { useServerTime } from '@okkkde/use-server-time/react';

export function Clock() {
  const { time, isRelativeAccurate } = useServerTime();
  return <span>{isRelativeAccurate ? String(time) : '等待校时'}</span>;
}
```

- **SSR**：`useServerTime()` 在服务端返回稳定的冻结占位快照（`{ time: 0, isRelativeAccurate: false }`），无需连接共享时钟。Vue 和 React 的服务端代码都应避免把请求级校时样本写入默认 `serverTime`。

### 原生微信小程序

#### 1. 全局自动接入（推荐，基础库 `>= 3.5.5`）

```js
// app.js
const { serverTime } = require('@okkkde/use-server-time');

App({
  onLaunch() {
    this.unbindClock = serverTime.syncByWxRequest();
    this.unbindPages = serverTime.bindPages();
  },
});
```

```xml
<!-- 页面 WXML 直接读取（无需改动页面脚本或传入路径列表） -->
<text>{{isRelativeAccurate ? time : '等待校时'}}</text>
```

- `syncByWxRequest()` 与 `bindPages()` 相互独立，停用时分别调用 `this.unbindClock?.()` 与 `this.unbindPages?.()`。
- 全局模式在路由完成后更新前台栈顶页面，首轮写入可能晚于页面的 `onShow`。业务需要在 `onShow` 立即读时可调用 `serverTime.now()`。
- 需要毫秒值时可将上面的调用改成 `serverTime.syncByWxRequest(options)`，使用前述配置。无法安全安装或第三方已接管时返回 `undefined`，最后解绑只在仍持有包装时还原原属性。预存的原函数可绕过包装。全局包装也观察第三方请求和 404。若只信任部分来源，请跳过全局绑定，在受信请求中手动校时。
- **省略配置或仅配头**。原参数不变，只监听任务的头事件。普通无效头可等下一次事件，选出候选或整份拒绝即结束。任务缺少监听能力或业务无参调用 `offHeadersReceived()` 清空监听时可能漏采。已采纳后取消不回滚。
- **配置正文**。不监听早头，只在首次 `success` 入口用最终 `res.header` 和按需读取的 `res.data`，不借早头或其时刻。缺最终头仍可用正文，清空头监听无影响。校时后同步调用业务回调。先到的 `fail`、`complete`、无成功的取消或末次解绑会阻止校时。只在安全副本上包装回调，可补缺省的 `success`。无法安全复制时原样转发并跳过采样。
- 两条路径均只调用原请求一次，保留原 `RequestTask`、`abort`、业务监听和同步异常。业务回调的接收者、参数、顺序、次数、返回值和异常保持不变。

#### 2. 逐页接入与旧版降级（基础库 `>= 2.9.2`）

```js
// pages/clock/clock.js
const { serverTimeBehavior } = require('@okkkde/use-server-time');

Page({
  behaviors: [serverTimeBehavior],
});
```

- 仅需兼容新旧基础库时，可在 `App.onLaunch` 保留 `serverTime.bindPages()`，并在低版本需要展示时间的页面同时声明 `behaviors: [serverTimeBehavior]`；高版本同时命中时按页面实例共享订阅，不会重复写入。
- **字段冲突保护**：本包预留 `time` 与 `isRelativeAccurate`。若页面 `data` 中已定义任一字段，该页面实例会跳过两个字段的自动写入与订阅，不影响其他页面。

#### 3. 仅读取当前时间

```js
const { serverTime } = require('@okkkde/use-server-time');

const nowMs = serverTime.now();
```

#### 4. 原生 TypeScript 映射

微信开发者工具构建 npm 后产出包根 CommonJS 模块。在小程序项目的 `tsconfig.json` 中将包根名映射到已安装的微信声明文件，编译产物仍保持包根 `require('@okkkde/use-server-time')`：

```json
{
  "compilerOptions": {
    "lib": ["ES2020"],
    "types": [],
    "skipLibCheck": false,
    "paths": {
      "@okkkde/use-server-time": ["./node_modules/@okkkde/use-server-time/dist/miniprogram/index.d.ts"]
    }
  }
}
```

## 调试面板 `console.warn` 警告与降级指引

仅当显式调用 `serverTime.bindPages()` 且安装失败时，通过 `console.warn` 向调试面板输出提醒；同一次运行中同一原因仅提醒一次，不弹窗、不输出业务数据。仅导入模块、仅使用 `serverTimeBehavior`、仅调用 `syncByWxRequest()` 或全局安装成功均不会输出警告。

| 失败原因                    | 调试面板输出示例                                                                                                                                                                          | 处理建议                                                                           |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 基础库低于 `2.9.2`          | `[@okkkde/use-server-time] bindPages() 未启用，当前基础库 <version>，全局模式需要 3.5.5 或更高版本，且低于 2.9.2 不支持页面行为。请升级基础库，或在需要时间时直接调用 serverTime.now()。` | 升级基础库，或在需要时间时直接调用 `serverTime.now()`                              |
| 基础库 `2.9.2` 至 `< 3.5.5` | `[@okkkde/use-server-time] bindPages() 未启用，当前基础库 <version>，全局模式需要 3.5.5 或更高版本。请在需要展示时间的页面添加 behaviors: [serverTimeBehavior]。`                         | 在需要展示时间的页面声明 `behaviors: [serverTimeBehavior]`                         |
| 缺少成对监听接口            | `[@okkkde/use-server-time] bindPages() 未启用，当前基础库 <version> 缺少必需监听接口（...）。请在需要展示时间的页面添加 behaviors: [serverTimeBehavior]，或直接调用 serverTime.now()。`   | 使用逐页 `behaviors: [serverTimeBehavior]`，或直接调用 `serverTime.now()`          |
| 注册异常（本次安装已回滚）  | `[@okkkde/use-server-time] bindPages() 未启用，当前基础库 <version> 注册页面路由或生命周期监听时发生异常，已回滚本次安装。请在需要展示时间的页面添加 behaviors: [serverTimeBehavior]。`   | 检查宿主环境限制，改用逐页 `behaviors: [serverTimeBehavior]` 或 `serverTime.now()` |

安装尚未结束时重入调用 `bindPages()` 会返回 `undefined`，仅表示该次调用未启用；它与注册异常按同一原因去重，等待外层安装结束后可重试，不表示外层安装已回滚。真正注册异常会回滚本次安装。

基础库版本无法读取时，缺少接口和注册异常的警告会省略版本。安装失败后仍可重试。

## 跨时区与夏令时

- 三端统一返回基于 UTC 的 Unix 毫秒时间戳。
- HTTP `Date` 响应头（含 RFC 9110 的三种格式，包括无时区标记的 `asctime`）均按 UTC 严格解析，不做本地时区偏移或固定加八小时处理。
- 切换设备时区、跨日或夏令时切换不会改变已校准偏移、`isRelativeAccurate` 或实际每 1000 毫秒的推进速率。当地时间格式化由业务层自行处理。

## 从旧版迁移

**破坏性变更**。从旧候选包或 `@local/use-server-time@1.3.1` 迁移时，删除根与 `/vue` 的 `syncByAxiosResponse` 导入。Vue 浏览器和 SSR 的钩子返回值及 `UseServerTimeReturn` 类型也已移除此字段。推荐切换到一次客户端绑定。省略配置的旧调用方式仍可调用，但自动样本现在受缓存、耗时和质量限制。没有独立的 `syncByBody`。

仅需处理单个可信响应时，可在客户端的成功拦截器中安全取头。手动 `syncByHeaders` 只校验本次日期和长度，不跨调用采样，调用方自行确认新鲜度。已验证的毫秒值可直接传给 `syncByTimestamp`，允许合法小数、同值和调低。两者返回采纳与否，拦截器必须另行返回原响应。

```ts
import { serverTime } from '@okkkde/use-server-time';

export function syncOnce<R extends { headers?: unknown }>(response: R): R {
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    try {
      serverTime.syncByHeaders(response.headers);
    } catch {
      // 响应头属性可能无法读取，业务仍需收到原响应。
    }
  }
  return response;
}
```

- 浏览器会话偏移仅写入 `sessionStorage.useServerTime.clockOffset`（十进制字符串，允许负值与显式 `0`），停止读写历史双键（不主动删除旧键），不再使用普通 `window` message 桥，仅监听当前非空 Service Worker 控制器的同基准目录 `server-time` 消息。
- 不公开 `/core` 子路径，也不在默认 `serverTime` 实例上暴露 `dispose()`。

## 兼容性与验证范围

- **Vue 3.0.11 类型兼容**。TypeScript 5.8.2 在 `skipLibCheck: false` 下检查该版本时，Node16、NodeNext、Bundler 均可能报告 `@vue/runtime-core/dist/runtime-core.d.ts:1334:33` 的上游 TS2344。
- **依赖隔离**。关闭无用代码消除（Tree Shaking）时，Vue 与 React 各入口仅需对应框架，微信专用入口自包含。
- **微信验证环境**。隔离复制用于检查包根解析、TypeScript 根名映射与受控宿主行为。微信开发者工具中的候选包需另行验证构建 npm、高基础库的全局接入、低基础库的逐页降级和调试面板警告。iOS、Android 微信客户端真机尚未实测。

## 许可

本项目沿用 [PolyForm-Noncommercial-1.0.0](./LICENSE) 许可协议。

## 回滚说明

如需回滚接入：

1. 先调用本包返回的解绑函数（如 `unbindServerTime()`、`unbindPages?.()`、`unbindClock?.()`）释放各自的绑定和订阅；宿主清理失败时可能残留已失效的拦截器或监听。
2. 恢复旧包版本、导入和调用方式，无需迁移采样数据；本包不会修改或删除业务方原有监听、页面构造器或历史存储键。
3. 回滚至旧版后，新标签页可能读到旧会话偏移估值，须重新经过一次有效校时。
