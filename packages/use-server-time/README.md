# @okkkde/use-server-time

服务器时间估算工具，支持原生微信小程序、Vue 3 与 React 18/19。应用接入请求校时后，各平台按相同规则估算 UTC Unix 毫秒时间戳。

> [!IMPORTANT]
> 本包仅提供客户端时间估算，最终业务时间校验与资格判定必须以服务端为准。HTTP `Date` 头仅有整秒精度；即使已采纳实时样本，也不承诺毫秒级准确。页面恢复后重新追时与校时偏差是不同事项；有可信毫秒时间源时可用 `syncByTimestamp(ms)`。

## 安装与依赖

```sh
pnpm add @okkkde/use-server-time
```

- **可选同伴依赖（Optional Peer Dependencies）**：`vue` `^3.0.0`、`react` `^18.0.0 || ^19.0.0`，按实际使用的框架按需安装。
- **零 Axios 运行时依赖**：`syncByAxios(client)` 使用本地结构化类型接收业务方已创建的 Axios 实例，不捆绑也不依赖 `axios`。
- **无 `/core` 子路径**：核心模块仅供包内复用，仅公开下方四个入口，运行时与 TypeScript 类型均拒绝 `/core` 及内部路径。

## 公开入口与 API

| 入口                                                                                | 公开导出                                             | 说明                                                                    |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------- |
| `@okkkde/use-server-time`（`.`）                                                    | `serverTime`、`useServerTime`、`syncByAxiosResponse` | Vue 3 入口（与 `/vue` 等价，同制式共享同一默认 `serverTime` 实例）      |
| `@okkkde/use-server-time/vue`                                                       | `serverTime`、`useServerTime`、`syncByAxiosResponse` | Vue 3 显式入口                                                          |
| `@okkkde/use-server-time/react`                                                     | `serverTime`、`useServerTime`                        | React 18/19 入口（同制式与 `.`、`/vue` 共享同一默认 `serverTime` 实例） |
| `@okkkde/use-server-time`（微信构建后包根） / `@okkkde/use-server-time/miniprogram` | `serverTime`、`serverTimeBehavior`                   | 自包含的原生微信小程序产物，零框架/Axios/浏览器依赖                     |

同一模块制式的 Web 入口共享默认时钟。ESM、CommonJS 和不同进程各自维护状态。调用方应通过各自的解绑函数释放订阅及请求绑定。真实 Axios 支持枚举拦截器，解绑时会核验回调身份；仅提供 `use`/`eject` 的兼容宿主应在重置或复用编号前先解绑。宿主枚举或移除失败时，旧回调会失效，但可能仍物理留在宿主中。扩展宿主自定义 `forEach` 若在最后一次同步访问命中后、返回前静默清空拦截器，本包无法可靠检测；建议先解绑再清空。本包显式末次解绑仍会核验身份。

### 方法说明

下表中 `ServerTimeSnapshot` 为 `Readonly<{ time: number; isRelativeAccurate: boolean }>`。

| 方法 / 成员                                               | 适用范围             | 语义与返回值                                                                                                                                                                                        |
| --------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serverTime.now(): number`                                | 全部                 | 返回当前估算的 UTC Unix 毫秒值，无订阅通知、不启动计时器                                                                                                                                            |
| `serverTime.getSnapshot(): ServerTimeSnapshot`            | 全部                 | 返回冻结的最近发布快照；内容未变时保持对象引用稳定                                                                                                                                                  |
| `serverTime.subscribe(listener: () => void): () => void`  | 全部                 | 订阅变化，返回独立幂等释放函数；首次订阅立即追时，末次退订停表                                                                                                                                      |
| `serverTime.syncByTimestamp(ms: number): boolean`         | 全部                 | 使用毫秒时间戳校时（含零偏移与同值采纳）；成功返回 `true`，拒绝返回 `false`                                                                                                                         |
| `serverTime.syncByHeaders(headers: unknown): boolean`     | 全部                 | 按 RFC 9110 严格解析 HTTP `Date` 响应头校时（拒绝超过 512 KiB 的响应、闰秒、溢出日期与重复头）；成功返回 `true`，拒绝返回 `false`                                                                   |
| `serverTime.syncByAxios(client: AxiosLike): () => void`   | Web 默认时钟         | 在业务方 Axios 实例的响应拦截器上监听成功响应（基于 `WeakMap` 管理）；返回幂等解绑函数                                                                                                              |
| `useServerTime()`                                         | Vue 3 / React 18、19 | Vue 返回 `{ time, isRelativeAccurate, syncByAxiosResponse, stop }`（首次读取引用才激活浏览器监听，作用域退出或调用 `stop()` 释放）；React 基于 `useSyncExternalStore` 返回只读 `ServerTimeSnapshot` |
| `syncByAxiosResponse(response: unknown): void`            | Vue 3（`.`、`/vue`） | 仅从单次响应中尝试读取 `Date` 头校时，不激活订阅或发起网络请求                                                                                                                                      |
| `serverTime.syncByWxRequest(): (() => void) \| undefined` | 微信小程序           | 可选的运行时包装 `wx.request` 以采集响应头 `Date`；可安全安装时返回独立解绑函数，否则返回 `undefined`                                                                                               |
| `serverTime.bindPages(): (() => void) \| undefined`       | 微信小程序           | 无参数启用全应用页面自动更新（需基础库 `>= 3.5.5`）；成功返回解绑函数，不支持或安装失败时向调试面板输出去重 `console.warn` 并返回 `undefined`                                                       |
| `serverTimeBehavior`                                      | 微信小程序           | 原生 `Page` 使用的 `Behavior`，通过 `pageLifetimes.show/hide` 与 `lifetimes.detached` 按页面实例隔离订阅（需基础库 `>= 2.9.2`）                                                                     |

## 使用示例

### Vue 3

```ts
// request.ts：在将响应解包为业务数据的拦截器之前绑定
import axios from 'axios';
import { serverTime } from '@okkkde/use-server-time';

export const client = axios.create({ baseURL: '/api' });
export const unbindServerTime = serverTime.syncByAxios(client);
// 仅在客户端退役时调用 unbindServerTime()
```

```vue
<script setup lang="ts">
import { useServerTime } from '@okkkde/use-server-time';

// 支持两种解构用法
const { time, isRelativeAccurate, syncByAxiosResponse, stop } = useServerTime();
// 或：const serverClock = useServerTime();
</script>

<template>
  <span>{{ isRelativeAccurate ? time : '等待校时' }}</span>
</template>
```

- 浏览器首次激活前已有有效实时校时，且首次激活批次内该样本仍有效时，可省略首次图标 HEAD；页面恢复可再次触发校时。
- **服务端渲染（Server-Side Rendering, SSR）**：缺少 `window` 或 `document` 时，每次调用 `useServerTime()` 都会返回独立的静态 `ref(0)`、`ref(false)` 和无副作用方法。客户端挂载后再读取实时值可以保持首帧占位。服务端需要读取本机时间时可使用 `Date.now()`。

### React 18 / 19

```ts
// request.ts
import axios from 'axios';
import { serverTime } from '@okkkde/use-server-time/react';

export const client = axios.create({ baseURL: '/api' });
export const unbindServerTime = serverTime.syncByAxios(client);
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
- **请求包装边界**：安装前已被模块提前保存的 `wx.request` 引用不会经过包装；若业务主动调用无参 `requestTask.offHeadersReceived()`，会同时清掉本包的校时监听；全局包装会观察所有经过它的请求（含第三方域名和 404），若只需信任特定后端，请不调用 `syncByWxRequest()`，改在业务请求层调用 `serverTime.syncByHeaders(res.header)`。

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

## 迁移差异（对比 `@local/use-server-time@1.3.1`）

- 取消对 Vue 和浏览器环境的强耦合，新增 React 18/19（`/react`）与原生微信小程序（包根 / `/miniprogram`）入口。
- 校时函数 `syncByAxiosResponse()` 单独调用不再启动订阅或联网；推荐改用 `serverTime.syncByAxios(client)` 或 `serverTime.syncByWxRequest()` 绑定请求客户端。
- 浏览器会话偏移仅写入 `sessionStorage.useServerTime.clockOffset`（十进制字符串，允许负值与显式 `0`），停止读写历史双键（不主动删除旧键），不再使用普通 `window` message 桥，仅监听当前非空 Service Worker 控制器的同基准目录 `server-time` 消息。
- 保留原 Vue 两种解构方式，但不公开 `/core` 子路径，也不在默认 `serverTime` 实例上暴露 `dispose()`。

## 兼容性与验证范围

- **Vue 3.0.11 类型兼容**。TypeScript 5.8.2 在 `skipLibCheck: false` 下检查该版本时，Node16、NodeNext、Bundler 均可能报告 `@vue/runtime-core/dist/runtime-core.d.ts:1334:33` 的上游 TS2344。
- **依赖隔离**。关闭无用代码消除（Tree Shaking）时，Vue 与 React 各入口仅需对应框架，微信专用入口自包含。
- **微信验证环境**。隔离复制用于检查包根解析、TypeScript 根名映射与受控宿主行为。微信开发者工具中的候选包验收覆盖构建 npm、高基础库的全局接入、低基础库的逐页降级和调试面板警告。iOS、Android 微信客户端真机尚未实测。

## 许可

本项目沿用 [PolyForm-Noncommercial-1.0.0](./LICENSE) 许可协议。

## 回滚说明

如需回滚接入：

1. 先调用本包返回的解绑函数（如 `unbindServerTime()`、`unbindPages?.()`、`unbindClock?.()`）释放各自的绑定和订阅；宿主清理失败时可能残留已失效的拦截器或监听。
2. 将导入与依赖恢复为旧包版本；本包不会修改或删除业务方原有监听、页面构造器或历史存储键。
3. 回滚至旧版后，新标签页可能读到旧会话偏移估值，须重新经过一次有效校时。
