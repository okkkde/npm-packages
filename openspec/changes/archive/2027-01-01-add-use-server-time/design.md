## Context

OpenSpec: required。External-Skill: exempt。README-Glossary: verified。检索范围、目录归属和术语判断见[提案的影响分析](proposal.md#impact)。

本设计对应[提案](proposal.md)与[增量规格](specs/server-time/spec.md)。以用户最后确认的 Axios 方案和后续微信试验修订先前双架构评审结论。目标仓库尚无成员包，源包为 `@local/use-server-time@1.3.1`，参考提交 `29b46b0`。源包首次调用才启动，不能把它描述成导入即启动。

## Goals / Non-Goals

- **目标**：应用只接一次请求。小程序可在应用启动时一次启用所有页面，也可只接入个别页面。即时读取和时间展示互不强制，关闭无用代码消除（Tree Shaking）也能隔离各平台依赖。
- **非目标**：替换内部仓库的包、修改宿主请求参数、后台轮询校时、承诺绝对时间精度或防作弊、发布到注册表。不支持跨模块制式或跨进程共享状态。

## Decisions

### 1. 接入方式与公开契约

下文 `.` 指 `@okkkde/use-server-time`。网页使用标准模块（ECMAScript Modules, ESM）与 CommonJS（CJS）双制式。同一制式的三个 Web 入口必须引用同一默认实例，不允许打成各带一份状态的独立文件。

| 入口 | 公开值 | 调用结果 |
| --- | --- | --- |
| `.`、`/vue` | `serverTime`、`useServerTime`、`syncByAxiosResponse` | Vue 3 的无参组合式函数（Composable）返回两个响应式引用（Ref）及 `syncByAxiosResponse`、`stop(): void` |
| `/react` | `serverTime`、`useServerTime` | React 18、19 的无参钩子（Hook）返回只读快照（Snapshot） |
| 微信构建后的包根、标准工具的 `/miniprogram` | `serverTime`、`serverTimeBehavior` | 独立的微信时钟和页面行为扩展（Behavior） |

包清单的 `exports` 仅列出 `.`、`/vue`、`/react`、`/miniprogram`。核心模块由包内相对路径复用，不提供 `/core` 的运行时或类型入口，不开放通配路径。纯 JavaScript 或 Node 消费者没有独立的无框架 Web 入口。

用户裁决（D1）。旧候选包从 `src/web/shared.ts` 转出内部工厂函数（Factory Function），使调用方可传入时钟与定时器。即使改成无参包装，业务仍需管理额外实例和销毁时机。为精简接口，取消 `createServerTime` 及其专用类型 `DisposableWebServerTimeClock` 的全部公开导出，不设替代名称。保留包内创建、注入和销毁能力以验证隔离、解绑与清理。外部按上表使用共享时钟，框架钩子和 Vue 兼容方法保持原样。

从共享模块、Vue 和 React 转出模块及三个 Web 入口逐层移除相关值和类型。对实际压缩包同时核对 ESM、CJS 的公开名称以及 `.d.ts`、`.d.cts` 声明。检查声明不存在 `CoreClockOptions`、`ReferenceClock`、`TimerController`、`MonotonicReading` 和可销毁时钟类型。单独核实微信入口与构建后包根，无需改变微信用法。

**微信应用**：在公共启动代码中显式安装，早于业务请求。若需在模块初始化时发请求，安装也应提前。

```js
// app.js
const { serverTime } = require('@okkkde/use-server-time')

App({
  onLaunch() {
    this.unbindClock = serverTime.syncByWxRequest()
    this.unbindPages = serverTime.bindPages()
  },
})
```

`syncByWxRequest()` 负责校时，`bindPages()` 负责展示，两者互相独立。上例无需传页面路径，各页模板都可直接读取 `{{time}}` 和 `{{isRelativeAccurate}}`，页面脚本无需修改。

**逐页接入和旧版降级**。只想在个别页面展示时，省略 `bindPages()`，在这些页面声明下方行为。需要同一份代码兼容新旧基础库时，保留 `bindPages()`，同时在旧版也需要展示的页面预先声明该行为。全局安装失败时只有已声明的页面会更新，新版同时启用两者也只写一次。

```js
// pages/index/index.js
const { serverTimeBehavior } = require('@okkkde/use-server-time')

Page({
  behaviors: [serverTimeBehavior],
})
```

只在按钮点击或 `onShow` 中判断截止时间可直接用 `serverTime.now()`，不需要展示配置。整体停用时分别调用 `this.unbindPages?.()` 和 `this.unbindClock?.()`，不随页面退出解除应用级绑定。

**网页应用**：使用现有客户端，在将响应转换为业务数据的拦截器（Interceptor）之前安装。Vue 和 React 项目均可从自己的入口取全套接口。

```ts
// Vue 的请求模块。client 是业务方创建的 Axios 实例
import { serverTime } from '@okkkde/use-server-time'
const unbind = serverTime.syncByAxios(client)
// 仅在客户端退役时调用 unbind()
```

```ts
// Vue 组件 setup 内
import { useServerTime } from '@okkkde/use-server-time'
const { time, isRelativeAccurate } = useServerTime()
```

```ts
// React 组件内调用 useServerTime
import { useServerTime } from '@okkkde/use-server-time/react'
function Clock() {
  const { time, isRelativeAccurate } = useServerTime()
  return isRelativeAccurate ? String(time) : '等待校时'
}
```

**方法表**（签名中的 `Snapshot` 表示 `Readonly<{ time: number, isRelativeAccurate: boolean }>`）：

| 签名 | 适用范围与语义 |
| --- | --- |
| `now(): number` | 全部。返回当前估算的毫秒值，无通知 |
| `getSnapshot(): Snapshot` | 全部。首次读取建立快照，其后保持最近发布值，冻结对象，内容不变保持引用 |
| `subscribe(fn: () => void): () => void` | 全部。订阅变化，返回独立幂等释放函数。订阅后可立即读当前快照 |
| `syncByTimestamp(ms: number): boolean`、`syncByHeaders(headers: unknown): boolean` | 全部。成功采纳含零偏移或同值返回 true，拒绝返回 false |
| `syncByAxios(client: AxiosLike): () => void` | Web 默认时钟。绑定成功响应，返回解绑函数 |
| `syncByAxiosResponse(response: unknown): void` | Vue 旧方法及具名导出。只检查本次响应，不激活订阅和联网 |
| `bindPages(): (() => void) \| undefined` | 微信专用。全应用启用，无参数。成功返回独立解绑函数，不支持或安装失败时向开发者示警并返回 undefined |
| `syncByWxRequest(): (() => void) \| undefined` | 微信专用。不能安全安装时返回 undefined，支持手动校时 |

默认时钟不公开 `dispose()`。调用方分别释放自己创建的订阅和请求绑定。首版不公开 `refresh`、字段映射或手工的页面绑定器。

### 2. 微信请求的安装和释放

原生 [wx.request](https://developers.weixin.qq.com/miniprogram/dev/api/network/request/wx.request.html) 的[响应头监听](https://developers.weixin.qq.com/miniprogram/dev/api/network/request/RequestTask.onHeadersReceived.html)属于单个请求任务（RequestTask）。为保留业务调用点，选用显式、可撤销的运行时包装（Runtime Wrapping）。不默认改写全局对象，也不要求换用另一个 request 方法。

1. 首次安装记录当前函数、完整属性描述符与所属对象。只在可安全写回并恢复时安装一层包装。禁止修改原型或硬改不可替换的属性。写入失败保留原行为。安装成功用独立句柄计数，重复安装复用，重复解绑无效。
2. 对原函数保留宿主上下文、参数与同步异常，原样返回任务。仅添加本包自己的响应头回调，收到首个有效 Date 时校时。监听不可用或注册失败不影响业务。应用自有监听、成功、失败、完成、取消和原任务身份都要保留。本包不调用无参清空，不包装 success 再采纳一次，不额外联网。
3. 最后解绑先使该次安装及旧请求回调失效。仅当前仍是自己的包装才还原原描述符，原无自有属性时去掉新增属性。第三方后装时不夺回控制权，旧包装只转发。未完成任务不因解绑被取消，迟到回调不能写时间。不得持有无界任务列表。
4. 接入前保存的函数可绕过包装。业务主动调用无参 `offHeadersReceived()` 会清掉校时监听。混用多个时间来源时无参自动接入会观察所有经过包装的请求，包括第三方域名和 404。若只信特定后端，建议不开全局包装，在受信请求层调用 `syncByHeaders(res.header)`。首版不增加域名配置或全局请求白名单。

**模拟器原理验证记录**（均为本机 HTTP 响应，校时回调仅记录日期）

| 操作 | 观察结果 | 运行基础库 |
| --- | --- | --- |
| 应用启动时安装，在独立页面和模块请求 | 包装可见，取到的 Date 与成功响应相同，原任务、取消与还原正常 | 3.18.1、3.18.3 |
| 先注册校时，再注册 A、B、C | 校时 → A → B → C → success → complete，各执行一次 | 3.18.1、3.18.3 |
| 同引用 A 注册两次，或单独移除 B | 校时 → A → C → success → complete | 3.18.1、3.18.3 |
| 两个不同引用、相同逻辑的 A | 两个都执行 | 3.18.3 |
| 移除 B 后再加回 | 校时 → A → C → B → success → complete | 3.18.3 |
| 业务无参清空监听 | 仅 success 和 complete，未校时 | 3.18.3 |
| 安装前保存原函数，或恢复后调用 | 业务回调正常，未校时 | 3.18.1、3.18.3 |

### 3. 微信页面与构建

- 应用全局启用。原生 [App](https://developers.weixin.qq.com/miniprogram/dev/reference/api/App.html) 没有全局继承 [Page.behaviors](https://developers.weixin.qq.com/miniprogram/dev/reference/api/Page.html) 的选项。使用基础库 3.5.5 起的[页面路由监听](https://developers.weixin.qq.com/miniprogram/dev/framework/app-service/route-event-listener.html)。在 `App.onLaunch` 安装，启动时等首次路由完成后取页栈，禁止在 `onLaunch` 直接读栈或替换 `Page`、`Component`。无需读取 `app.json`、传入路径或维护名单。所有由当前应用实例管理的页面均按可见性自动接入，包括后续新增的页面和普通分包页面。
- 在 `wx.onBeforeAppRoute` 暂停旧页写入，`wx.onAppRoute` 执行时读取 `getCurrentPages()` 栈顶，按实际实例切换。遇卸载前通知立即作废该实例。应用隐藏停止页面订阅，恢复时重新核对栈顶。仅在应用位于前台、路由已确定且页面为当前栈顶实例时更新，处理快速切换、同路径不同实例、切换标签页、返回与重新启动。无活跃需求时停表。保留用于下次激活的路由和前后台监听直到最后一个应用级页面配置解绑。
- 仅当平台版本和所需能力满足要求，且路由前后、卸载前、应用显示及隐藏的注册和解除接口均成对可用时安装。不可用或安装异常时撤销已安装部分并返回 undefined。重复调用复用一套监听，每个解绑函数只释放自身一次，最后解绑按原函数移除监听。与逐页行为共享按实例管理的写入逻辑，多个来源同时命中只订阅和写入一次。页面更新不依赖请求包装。
- 开发者警告（Developer Warning）。仅在显式调用 `serverTime.bindPages()` 失败时，通过微信小程序 [console.warn](https://developers.weixin.qq.com/miniprogram/dev/api/base/debug/console.warn.html) 输出到调试面板。区分基础库低于 3.5.5、缺少必需监听接口、注册异常三种原因。标明包名、方法名、实际原因及逐页接入方式。版本可读时附当前版本，未知时不猜测。低版本示例为「[@okkkde/use-server-time] bindPages() 未启用，当前基础库 3.4.0，全局模式需要 3.5.5 或更高版本。请在需要展示时间的页面添加 behaviors: [serverTimeBehavior]。」若当前版本也低于 2.9.2，则提示升级基础库或直接调用 `serverTime.now()`，不推荐不可用的行为。
- 同一小程序运行期间，模块实例对同一原因只提醒一次。去重只影响日志，后续调用仍可重试。仅导入、只用逐页行为、只调用请求校时或全局安装成功均不触发此警告。不得弹窗或输出业务数据。日志接口缺失或抛错不影响回滚、返回值、逐页订阅和请求校时。
- 使用[原生页面行为](https://developers.weixin.qq.com/miniprogram/dev/framework/component-framework/behaviors.html)的 `pageLifetimes.show/hide` 与 `lifetimes.detached`，以页面实例隔离订阅。原生 Page 的 behaviors 需基础库 2.9.2 起，最低支持范围以验收记录为准。行为定义与激活分离，无微信全局的标准工具加载时仍能读取时钟，不执行宿主调用。真实 Page 场景须验证首显、返回和销毁，不能用手工生命周期示例代替。
- 全局模式在路由逻辑完成且页面可见时、逐页模式在页面显示时同步重算并用同一次 `setData` 发送两个字段。只有快照变化才再发，载荷仍为两字段。应用级写入可能晚于页面 `onShow`，模板需允许首次写入前无值，业务逻辑不得依赖 `onShow` 中的 `this.data.time` 已刷新。重复显示幂等，隐藏或退出后不回写，不覆写业务生命周期。逐页模式仅在配对存在 `wx.onAppShow/offAppShow` 时为活跃需求注册恢复监听，与全局模式复用，按同一回调解绑，合并相邻页面恢复通知。
- 字段保护。接入页面为本包预留 `time` 和 `isRelativeAccurate`，业务逻辑不同时写这两个字段。两种模式首次写入前均检查 `page.data`，任一字段已由业务定义则该实例跳过两个字段的写入与订阅，其他页面照常运行。按页面实例记录本包已写入的字段归属，返回、重新绑定或两种模式重叠时不把自己的数据误判为冲突。行为定义不预填这两个字段。
- 全局模式下即使当前页模板没有引用时间，仍会随时钟更新调用 `setData`，不能通过模板内容推断需求。只需少数页面展示时采用逐页模式。低于行为支持版本时仍可显式读取 `serverTime.now()`。
- 模拟器路由原理验证。开发者工具 2.02.2612232、基础库 3.18.3，三个临时页面。当时的探针仅向首页写入，用于确认事件顺序。首页无 Behavior，从 `App.onLaunch` 注册监听，在冷启动、返回和切回标签页时分别将序号 1、2、3 写入首页，其他两页未写入。移除 `onAppRoute` 回调后再次返回，模板仍显示 `3 true`。三次均先触发页面 `onShow`。另加 Behavior 观察到显示、隐藏与页面自有回调共存，重新启动时触发 `detached`。此次仅验证事件和写入时序，未测试无参数全局接入、正式包、后台恢复或真机。
- 独立构建将核心和微信逻辑内联为 `dist/miniprogram/index.js`，同时提供闭合的 `index.d.ts` 和标记 CommonJS 的局部 `package.json`。按[微信 npm 规则](https://developers.weixin.qq.com/miniprogram/dev/devtools/npm.html)将 `miniprogram` 指向该目录。原生 TypeScript 示例仅在自身配置中将根包名的 `paths` 指向安装包中的该声明，编译后仍须是包根 require。普通打包器单独验证 `/miniprogram`。

### 4. Axios 绑定

`AxiosLike` 使用本地结构，`interceptors.response` 只要求 `use(fulfilled: <R>(response: R) => R): number` 和 `eject(id: number): void`。兼容函数型客户端，保留方法接收者。Axios 仅放根开发依赖（Development Dependency），不进入成员清单、运行图或发布声明。以真实实例校验，避免仅用宽松替身。

- 每个时钟以响应管理器为弱映射（WeakMap）键。仅在 use 返回非负安全整数（含 0）后激活。非法结构或编号抛 TypeError，注册异常透出，失败的回调保持失活。不使用私有 handlers、clear 或 defaults。
- 同一绑定独立计数，每个释放函数捕获具体绑定身份且只生效一次。回包先验活性与身份，仅读成功响应，坏头和内部异常不得影响原响应，拒绝原因原样透传。
- 有枚举能力时，复绑、回包和末退核验原回调身份。外部清空后重新安装，旧编号复用时不误删，核验失败不盲删。只有 use/eject 时要求宿主先解绑再重置，末退使绑定失效并按原编号移除。旧句柄不能释放新回调。详见[官方拦截器说明](https://axios-http.com/docs/interceptors)与 [1.13.2 的编号实现](https://github.com/axios/axios/blob/v1.13.2/lib/core/InterceptorManager.js)。

### 5. 估值、恢复与资源所有权

- 源 `src/index.ts:43–209,239–312,315–455` 确立偏移估算、大小过滤、恢复时追时及 Vue 接口。优先以时间原点加单调时钟（Monotonic Clock）为参考。无估值时使用本地时间。偏移等于样本时间减采样参考，展示值等于当前参考加偏移。首次激活平台切换参考系须保持已有估值连续。每秒按读数重算，不累计节拍。
- 超文本传输协议（Hypertext Transfer Protocol, HTTP）日期按[日期语法](https://www.rfc-editor.org/rfc/rfc9110.html#section-5.6.7)显式解析三种格式，拒绝溢出日历和秒 60，不回退宽松解析。按接收时刻的协调世界时（Coordinated Universal Time, UTC）日历处理两位年份，以未来 50 年的完整时刻为上界，超过则减百年。四位年份按字面处理，规避 0–99 年自动加 1900。保留 Headers.get 的接收者，重复头拒绝。仅合法样本和修正结果可原子更新，Content-Length 超过 512 KiB 跳过。
- 三端用 [Unix 毫秒时间戳](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date#the_epoch_timestamps_and_invalid_date) 表达绝对时刻。三种 HTTP 日期均按 UTC 解析，包括不写时区的 asctime。禁用本地日期构造、`getTimezoneOffset()` 补偿和固定加八小时。校准偏移只反映时钟误差。切换时区（Time Zone）、跨日及夏令时（Daylight Saving Time, DST）变化不改变偏移、可信标记或剩余时长。业务自行格式化为用户或交易市场的当地时间。核心不依赖 `Intl`，不接受无时区的业务日期字符串。
- 首订刷新，独立令牌计数，通知时复检订阅有效性，隔离回调异常与重入。只有一个计时器。核心订阅与框架订阅分开计数，只有框架钩子激活浏览器。末个框架消费者退出即释放浏览器监听、资源观察和自动请求，不误停核心消费者。
- 仅有效实时校准后，Web 适配层将有变化的偏移以十进制写入 `sessionStorage.useServerTime.clockOffset`。允许负值及显式零，拒绝空白、十六进制、非有限值与无效估值。旧缓存只用于估算，标记 false。停止读写历史双键，防止跨标签页混用。不删旧值，不新增跨会话存储。
- 首次 Web 激活前已有实时校准时只跳过该次初始 HEAD。恢复可见立即重算，再请求同源 favicon，保留同源 404 的有效 Date。以微任务合并同步订退，最后退出尝试取消并废弃代次。旧请求及清理回调不能覆盖新状态。资源计时（Resource Timing）仅对可确证同一请求且完整地址匹配、有效非零、未超当前时刻的记录补偿。普通 Axios 或微信响应默认按接收时刻。自动请求在途期间有新主动样本，除能证明自动样本更新外一律保留主动样本。无法判序的主动响应按接收次序处理。
- 仅监听服务工作线程（Service Worker）当前非空控制器发送的消息，前缀取文档基准目录路径，后接 `server-time`，严格检查 `data.time`。停用原普通窗口消息桥。单调读数抛错、非有限或倒退时，下次发布作废旧锚点、回退本地、降为 false 且不写缓存。双钟仍推进但差异大时保留单调推算并补校，不猜测系统改时或休眠时长。

### 6. 框架生命周期与测试入口

- Vue 缺少 window 或 document 任一个时，在建立观察和访问默认实例前返回每次独立的静态引用及无副作用方法。浏览器调用时同步登记清理，仅首取响应式引用时激活。Vue 3.0 兼容清理只登记释放，避免隐式追踪，作用域外用 stop。禁止通过观察器是否执行来判定服务端渲染（Server-Side Rendering, SSR）。
- React 使用 `useSyncExternalStore`，首订后补检渲染至提交间的快照变化，以引用相等避免重复渲染。SSR 使用稳定占位。不承诺 Vue 水合（Hydration）首帧内容一致，消费方可在挂载前保持占位。
- 两端 SSR 钩子均不读写共享校准状态、不发请求、不启表。若服务端业务需要当前机器的时间，可直接读取 `Date.now()`。不要将单个请求的数据写入共享 `serverTime`。本包不提供按请求或按后端创建独立时钟的公开能力。
- Web 各入口分支分别提供 ESM 与 CJS 及对应声明。Vue 和 React 为可选同伴依赖（Optional Peer Dependencies），成员另声明编译需要的框架和类型开发依赖。根测试声明自身依赖，独立安装目标版本验证。根 `check` 通过成员 build 运行源码类型检查与构建，成员 test 以 `pnpm -w run test:server-time` 进入根测试，不递归根 test。

## Risks / Trade-offs

- **候选包兼容性**。试用旧候选包时若已导入工厂或专用类型，升级后需移除这些导入。共享同一时间来源的浏览器业务可直接使用 `serverTime` 与各自的释放函数。需要多个互相隔离的时间来源时，共享时钟无法等价替代，调用方须自行隔离。原 Vue 兼容用法和小程序使用方式不变。

- **微信运行差异**。本机开发者工具 2.02.2612232，模拟器基础库 3.18.1 的 10 个场景和 3.18.3 的 14 个场景已验证原理。独立模块请求能被包装，任务身份、取消和恢复正常。不同监听按注册顺序执行，相同引用重复注册只执行一次。监听清空、逆序等扩展场景仅第二组验证。以本地 HTTP 服务及记录 Date 的函数试验，未验证正式候选包、真机或所有版本，不把观测顺序当平台承诺。
- **类型与版本**。TypeScript 5.8.2 已在内存中用 Axios 1.13.2 两种模块声明验证候选签名。尚未运行正式集成。本机 Node 24.11.0 与项目 26.12.0 有差距，实施时需核实 pnpm 12.31.0 和严格检查结果。
- **许可与范围**。沿用源许可及归属，不引入原私有日志等依赖。许可变化、正式发布、仓库外迁移均须另行决定。历史和两项审计依据见[提案](proposal.md)。

## Migration Plan

1. 在本仓库新增包，初始 `0.0.0` 配 minor 变更记录，首次目标 `0.1.0`。用候选压缩包验证，不执行升版、发布或推送。
2. 原 Vue 使用者换包名，保留两种解构。校时函数单独使用不会启表。新接入优先绑定客户端或微信请求，避免同一响应重复手动校时。
3. 回滚时先释放本包创建的绑定，恢复旧导入和版本。仅撤回本次差异，不删除整个规划目录、宿主监听或历史数据。旧版可读取同会话偏移，新标签页可能读到过期估值，须重新校准。
