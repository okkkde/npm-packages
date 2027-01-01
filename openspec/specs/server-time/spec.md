# 服务器时间规格

## Purpose

让微信原生小程序、Vue 和 React 使用同一套服务器时间估算规则。调用方可读取即时估值、订阅展示时间或复用现有请求校时，并能在页面离开和请求解绑后停止更新。

## Requirements

### Requirement: 入口与依赖隔离

包 MUST 提供独立的运行时代码和类型声明。核心模块仅供内部复用，不依赖框架、浏览器或微信。导入任一入口不得发请求、读写存储、创建定时器、替换请求函数或注册全局监听。

#### Scenario: 按框架导入

- **WHEN** 业务从根、`/vue` 或 `/react` 导入
- **THEN** 根和 `/vue` 的公开运行时值仅为 `serverTime`、`useServerTime` 和 `syncByAxiosResponse`，`/react` 仅为 `serverTime` 和 `useServerTime`。同一模块制式的三个 Web 入口共享默认时钟。

#### Scenario: 创建独立时钟的能力仅供包内使用

- **WHEN** 消费者从任一公开入口读取运行时导出或检查类型声明，包括微信构建后的包根
- **THEN** 入口均不提供 `createServerTime`、其他创建时钟的工厂函数（Factory Function）或 `DisposableWebServerTimeClock` 类型。类型检查拒绝导入这些名称。公开声明不包含内部时钟选项、参考时钟或定时器控制类型，默认时钟不提供 `dispose()`。

#### Scenario: 核心模块对外不可见

- **WHEN** 外部消费者通过支持包导出映射（Package Exports）的运行时或类型解析器访问 `/core` 或内部文件子路径
- **THEN** 解析失败。公开路径仅为根、`/vue`、`/react`、`/miniprogram`，不提供通配符或类型别名绕过限制。

#### Scenario: 隔离消费者

- **WHEN** 关闭无用代码消除（Tree Shaking），在没有 Axios 的环境分别加载候选包
- **THEN** 微信专用入口无需框架，Vue 和 React 只需要各自的可选同伴依赖（Optional Peer Dependency），任何入口的公开声明均不要求解析 Axios。

#### Scenario: 微信只复制专用目录

- **WHEN** 微信开发者工具按包清单的 `miniprogram` 字段构建 npm
- **THEN** 原生 JavaScript 和 TypeScript 编译后的代码均从包根取得 `serverTime` 与 `serverTimeBehavior`。微信包根和标准工具的 `/miniprogram` 仅公开这两个运行时值。专用目录的代码与声明自包含，无外部依赖、浏览器类型、Vue、React 或 Axios 绑定层。

### Requirement: 校时与可信状态

时钟 SHALL 用毫秒时间戳（Timestamp）表示时间。仅本次运行采纳有效实时样本后 `isRelativeAccurate` 才为真。该值不提供精度或防篡改保证。

#### Scenario: 校准前后读取

- **WHEN** 调用 `syncByTimestamp(ms)` 或以合法超文本传输协议（Hypertext Transfer Protocol, HTTP）日期调用 `syncByHeaders(headers)`
- **THEN** 仅接受有限且在 (0, 8640000000000000] 内的毫秒值和有效修正结果。采纳后立即发布，返回 true，零偏移或显示值不变也算采纳。未校准且无估值时按客户端时间推进。

#### Scenario: 验证响应头

- **WHEN** 输入普通对象、支持 `get` 的响应头或微信 `res.header`
- **THEN** 大小写无关地提取唯一 Date。支持 IMF-fixdate、rfc850-date 和 asctime-date，按协调世界时（Coordinated Universal Time, UTC）校验真实日历和时分秒。两位年份按接收时刻向未来最多 50 年解释。拒绝闰秒、数值串、重复同名头、数组和非法日期。体积缺失或等于 524288 字节可采纳，超过则拒绝。

#### Scenario: 跨时区与夏令时

- **WHEN** 三端在不同设备时区（Time Zone）使用相同的参考时刻和校时样本，或仅更改时区、跨越夏令时（Daylight Saving Time, DST）切换点
- **THEN** 同一瞬间的 `now()`、同一发布时刻的 `time`、校准偏移与可信状态一致。实际经过一秒，时钟推进 1000 毫秒，即使当地时间跳过或重复一小时。展示格式由调用方决定。

#### Scenario: 坏样本与请求乱序

- **WHEN** 输入无效、读取响应头抛错、已知样本更早或自动请求所属订阅已结束
- **THEN** 拒绝样本，手动校时方法返回 false，不污染偏移、校准标记、快照、缓存或调度。自动请求发出后已有新主动样本时，除非可靠时序能证明自动样本更新，否则不得覆盖。

### Requirement: 订阅与时钟推进

`now()` SHALL 每次按参考时钟重算即时估值。`getSnapshot()` 返回冻结的最近快照（Snapshot），仅内容改变才更换引用。无订阅时读时钟或手动校时不得启表。

#### Scenario: 多消费者与重入

- **WHEN** 同一函数订阅两次、通知中退订或再次校时，或其中一个回调抛错
- **THEN** 每份订阅均可独立重复释放，其他有效订阅继续收到变化。一个时钟至多一个每秒定时器，最后一份释放后为零。调用方通过各自的退订函数释放资源，不能销毁其他消费者共享的默认时钟。

#### Scenario: 恢复与参考时钟故障

- **WHEN** 页面从冻结恢复或计时器迟到
- **THEN** 在当前事件按最新有效参考读数重算，不能累加漏掉的秒数。已建立的单调时钟（Monotonic Clock）失效或倒退时，在下一发布点作废旧锚点、回退本地时间并标为未校准，禁止写入错误偏移。

### Requirement: 网页框架共享与释放

Web 平台 SHALL 只由框架钩子（Hook）的活跃需求管理。普通核心订阅不触发浏览器联网或页面监听。

#### Scenario: 首次启用、恢复与末次退出

- **WHEN** 首次出现 Web 订阅，或文档从隐藏恢复可见
- **THEN** 立即追时，按需发起同源图标 HEAD 校时，同一时刻至多一个有效请求。同源 404 的有效 Date 可用。仅首次启用前已有实时有效样本时跳过该次初始请求，缓存不算。最后一份 Web 订阅退出时释放平台资源，保留其他核心订阅所需的时钟。

#### Scenario: 会话恢复与消息

- **WHEN** 读取历史会话偏移或接收服务工作线程（Service Worker）消息
- **THEN** 合法会话偏移含零只恢复估值，不覆盖本次实时样本。停读且不删历史双键。仅接收当前非空控制器发出的符合约定的时间消息。普通窗口消息、存储异常、请求失败不提升可信状态。

#### Scenario: Vue 3 和服务端渲染

- **WHEN** 调用 Vue 的 `useServerTime()`
- **THEN** 返回 `time` 和 `isRelativeAccurate` 两个响应式引用（Ref）、`syncByAxiosResponse` 和 `stop`。浏览器首取引用才激活，仅取兼容方法不激活。销毁作用域或调用 stop 后不可重新激活该订阅。无窗口或文档时，服务端渲染（Server-Side Rendering, SSR）每次获得独立的 0 和 false 占位，无请求和计时器。

#### Scenario: React 订阅

- **WHEN** React 18 或 19 调用 `useServerTime()`，包括严格模式（Strict Mode）重复挂载
- **THEN** 返回稳定快照，订阅时能观察渲染至提交间的变化，值未变不重复通知，卸载后释放。服务端提供稳定的 0 和 false 占位。

### Requirement: Axios 实例自动校时

`serverTime.syncByAxios(client)` MUST 直接接收 `axios.create()` 返回的函数型实例，安装成功响应拦截器（Interceptor）并返回独立解绑函数。绑定本身不发请求、不启动时钟。

#### Scenario: 绑定与透明传递

- **WHEN** 对同一时钟和响应管理器重复绑定
- **THEN** 仅安装一份回调。检查成功响应头，响应和拒绝原因均按原对象传递。坏响应不抛出校时异常。非法客户端或非法注册编号抛出 TypeError，注册异常原样透出，失败不留下有效绑定。

#### Scenario: 重置、旧句柄与在途响应

- **WHEN** 多个句柄释放、宿主清空后复用编号或解绑后重新绑定
- **THEN** 释放幂等，末次释放先失效再只移除自身。能枚举时校验原回调身份，已移除则复绑重新安装，不盲删复用编号。只有 use/eject 的宿主须先解绑再重置，正常末退按有效编号移除。旧句柄或迟到回调不得影响新绑定。

### Requirement: 微信应用统一校时

小程序 SHALL 在显式调用 `serverTime.syncByWxRequest()` 后为后续 `wx.request` 注册响应头监听。接入不要求替换业务调用点、不产生额外请求，保留手动传入响应头的能力。

#### Scenario: 接入成功与业务回调共存

- **WHEN** 应用启动时接入，其他页面或模块随后调用 `wx.request(options)`
- **THEN** 原方法执行一次，返回同一请求任务（RequestTask），保留取消、业务响应头监听、成功、失败、完成及同步异常语义。本包每任务最多采纳一次有效样本，不能清空业务监听。无响应头的取消请求不得校时。

#### Scenario: 不支持、旁路和监听清空

- **WHEN** 原方法不可安全替换、任务不支持监听、业务使用安装前保存的原函数，或主动清空全部响应头监听
- **THEN** 无法安装时返回 undefined 且保持原方法；已发出的请求仍按原语义返回。无法观测的响应不保证校时，业务可显式使用 `syncByHeaders(res.header)`，不得为补偿再发请求。

#### Scenario: 重复安装与还原

- **WHEN** 多次安装、逐次解绑，或安装后其他代码又替换了 `wx.request`
- **THEN** 成功安装返回幂等解绑函数，重复安装只共享一层包装。最后解绑使旧回调失效，仅在当前仍由本包控制时恢复原属性描述符（Property Descriptor）。不得覆盖后装的方法或修改其他监听。

### Requirement: 微信页面声明式订阅

微信入口 SHALL 支持应用启动时调用无参数的 `serverTime.bindPages()` 为整个应用启用页面更新，并保留逐页 `behaviors: [serverTimeBehavior]` 行为扩展（Behavior）。两种方式均无需转发生命周期（Lifecycle）或开启全局请求包装。

#### Scenario: 应用一次启用全部页面

- **WHEN** 在基础库 3.5.5 及以上且所需监听可用的环境中从 `App.onLaunch` 调用一次 `serverTime.bindPages()`，发生冷启动、跳转、返回、切换标签页或前后台切换
- **THEN** 无需配置路径、逐页声明行为或替换全局页面构造器。当前应用实例下的页面均自动接入，含新增页及普通分包页面。路由逻辑完成后只为前台栈顶且无字段冲突的实例订阅，切走、隐藏或卸载即停写，恢复时重新判断。页面 `onShow` 可早于首次写入。

#### Scenario: 逐页使用与兼容降级

- **WHEN** 未调用 `bindPages()`，或版本过低、监听能力缺失、安装中途失败
- **THEN** 尝试安装但未成功时返回 undefined 并撤销本次已装监听。支持页面行为的环境中，仅预先声明 `serverTimeBehavior` 的页面在可见时订阅。未声明的页面不写入，不影响请求校时和 `now()`。

#### Scenario: 全局启用失败时提示开发者

- **WHEN** 显式调用 `serverTime.bindPages()`，遇到基础库版本低于 3.5.5、缺少必需监听接口或注册异常
- **THEN** 使用 `console.warn` 在小程序调试面板输出警告（Warning），包含包名、方法名、失败原因和可行的降级方式。低版本提示最低版本 3.5.5，已知当前版本时一并显示。支持逐页行为时提示 `behaviors: [serverTimeBehavior]`，低于 2.9.2 时提示升级或使用 `serverTime.now()`。同一运行的模块实例对每类原因只警告一次，不妨碍重试。不得向用户弹窗。即使日志不可用，仍须撤销部分安装并返回 undefined。

#### Scenario: 正常使用时无降级警告

- **WHEN** 仅导入包、单独使用逐页行为或请求校时，或者全局安装成功
- **THEN** 不输出 `bindPages()` 降级警告。

#### Scenario: 重复启用与独立解绑

- **WHEN** 多次调用 `bindPages()`、同页声明行为或释放其中一份绑定
- **THEN** 每次成功调用返回独立幂等解绑函数，共用一套全局监听。两种方式重叠时同一实例只订阅一次，每次更新只写一次。最后解除全局绑定后释放专属监听，保留逐页行为及请求绑定。

#### Scenario: 保留页面已有业务字段

- **WHEN** 准备首次向页面写入，业务数据已有 `time` 或 `isRelativeAccurate` 任一字段
- **THEN** 该页面实例不接入展示，两字段均不写入，其他页面继续工作。重新显示、重复绑定时识别本包自己的既有写入。

#### Scenario: 显示、隐藏与销毁

- **WHEN** 已接入且无字段冲突的页面首次显示、重复显示、隐藏、重新显示或卸载
- **THEN** 全局模式在路由完成且页面可见时、逐页方式在首显和重显时立即用 `setData` 同时写入 `time`、`isRelativeAccurate`，其后仅快照变化时写入这两个字段。重复显示不重排节拍，隐藏停止回写，卸载后永久释放。页面自有生命周期照常运行。

#### Scenario: 多页与只读使用

- **WHEN** 两个实例中一个退出，或使用者只调用 `serverTime.now()`
- **THEN** 其他活跃实例不受影响，最后活跃实例退出后无其他订阅则停止计时，仅保留仍有应用级登记所需的监听。只读调用无需行为扩展或定时器，应用级请求绑定独立于页面订阅存在。

## 术语表（Glossary）

目前没有项目私域术语。

| 中文术语 | 英文术语（English Term） | 缩写 | 定义与使用边界 |
| -------- | ------------------------ | ---- | -------------- |
