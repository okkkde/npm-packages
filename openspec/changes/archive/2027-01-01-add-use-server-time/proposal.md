## Why

现有 `@local/use-server-time@1.3.1` 依赖 Vue 及浏览器环境，原生微信小程序和 React 无法直接共用。目标是在本仓库提供一个 npm 包，应用统一接入一次校时，微信小程序无需维护页面路径清单，三端无需各自维护时钟。

## What Changes

- 新增 `@okkkde/use-server-time`。默认入口与 `/vue` 支持 Vue 3，`/react` 支持 React 18、19。三个入口共享默认时钟，对外提供 `serverTime` 和 `useServerTime`，默认入口与 `/vue` 另保留旧用法 `syncByAxiosResponse`。核心模块仅供包内复用，不发布 `/core` 子路径。
- **BREAKING**（仅相对未发布的候选包）。按用户精简公开接口的决定，所有入口均不提供创建独立时钟的工厂函数（Factory Function）`createServerTime` 或专用类型 `DisposableWebServerTimeClock`。业务直接使用默认时钟。服务端渲染（Server-Side Rendering, SSR）时框架钩子返回静态占位，不为每个请求创建或校准时钟。
- 以毫秒时间戳（Timestamp）和超文本传输协议（Hypertext Transfer Protocol, HTTP）的 Date 响应头校时。三端使用协调世界时（Coordinated Universal Time, UTC）基准的 Unix 毫秒值。随时读取 `now()`，需要持续展示时再订阅。切换时区不改变同一时刻的数值，展示时区由业务决定。时间仅为客户端估算，最终业务资格由服务端判定。
- `serverTime.syncByAxios(client)` 接收已有实例，自动监听成功响应，返回解绑函数。Axios 仅用于仓库开发测试。Vue 与 React 是可选同伴依赖（Optional Peer Dependencies）。
- 原生微信小程序在应用启动时可选调用一次 `serverTime.syncByWxRequest()`，此后继续使用 `wx.request`。在 `App.onLaunch` 调用一次无参数的 `serverTime.bindPages()`，全应用的普通页面和分包页面随显示自动接入，无需填写路径或修改页面脚本。只更新当前可见页，保留已有同名业务字段。全局模式依赖基础库 3.5.5 起的路由监听。显式调用 `bindPages()` 但基础库不支持或安装失败时，通过 `console.warn` 在调试面板提示原因和逐页接入方式，同一次运行同一原因只提示一次。需要兼容旧版时，在需要展示的页面预先声明 `behaviors: [serverTimeBehavior]`，也可以只用这种逐页方式。只读 `now()` 无需任何页面配置。
- 微信工具复制独立产物，使用包根。支持标准子路径的工具可使用 `/miniprogram`。关闭无用代码消除（Tree Shaking）后仍须保证框架隔离。

## Capabilities

### New Capabilities

- `server-time`：跨端时钟、校时输入、框架适配、请求监听、订阅清理与包分发。

### Modified Capabilities

无。本仓库尚无该包或既有主规格。与旧包的迁移差异见[设计](design.md)。

## Impact

- 本次修订沿用进行中的 `add-use-server-time`。原设计要求公开无参工厂，候选包实际还接受内部计时参数。用户决定取消整个公开工厂。受影响的旧版验收结论须以修订后的候选包复核。变更尚未发布，仍按新增包准备 minor 变更记录。所有验收均可在发布前完成。
- 补查 `openspec/specs/` 与 `openspec/changes/archive/`，按入口与依赖隔离、按框架导入、多消费者与重入、`createServerTime`、`dispose`、`DisposableWebServerTimeClock`、变更名和下述路径检索，两目录均为空。核对 `packages/use-server-time/src/` 下的 Web 共享模块、框架入口、微信入口，以及 `tests/use-server-time/` 下的框架、隔离消费和核心测试。现有工厂导出、服务端示例和正向导入测试需同步调整，内部独立时钟仍供核心及 Axios 测试使用。

- OpenSpec: required。变更 `add-use-server-time` 涉及公开接口、可选的全局请求包装、应用级路由监听与页面数据写入、开发者警告、类型与构建行为。目前只创建规划文件。实施范围为 `packages/use-server-time/`、根 `tests/use-server-time/`、`package.json`、`pnpm-lock.yaml`、根和包说明、`.changeset/`。不修改源仓库或业务应用，不安装到业务项目，不发布。
- 历史核查：目标提交 `7958930`。按 `server-time`、`use-server-time`、`useServerTime`、`syncByAxios`、`wx.request`、订阅恢复、平台隔离、上述路径及变更名检索。初始化前无 OpenSpec 根，初始化后变更、主规格及归档目录均为空，历史无对应需求或场景。根说明、工作区清单与检查流程要求成员位于 `packages/*`，根目录统一管理锁文件和测试。
- 参考指定会话 `01a2c9bc-773b-7ba1-9e2b-235e29708eb7`、源仓库 `internal-packages` 的 `29b46b0:packages/use-server-time` 下的源码、说明、包清单、原用法和测试，及用户随后确认的 Axios 依赖方案、微信接入讨论和模拟器实验。此前只读评审覆盖共享时钟和多入口。按 `/core`、`wx.onAppRoute`、无参 `bindPages()`、`console.warn`、`serverTimeBehavior`、时区与夏令时补查主规格、归档、根说明及分发清单，未发现历史约束。微信接口和 Web 导出以本版为准。
- External-Skill: exempt。目标 `skills/*/SKILL.md`、`.agents/skills/`、根说明、包清单及分发配置未见消费方技能或误置内容。源包随包附带的 `skills/use-server-time/SKILL.md` 面向旧 Vue 环境，目标仓库没有对应安装或分发契约。全局和逐页用法、降级警告均以包说明与可验证示例交付，不复制旧技能。
- README-Glossary: verified。核对目标主规格、归档、根术语表及源包用语。时区、夏令时、路由、控制台警告、偏移量、快照、行为扩展等均为通用概念，`bindPages` 为方法名，`isRelativeAccurate` 为校准状态字段，无新增项目私域概念或映射。根说明更新成员及命令，保留空术语表。
- 配套[增量规格](specs/server-time/spec.md)和[实施清单](tasks.md)供同次审批。旧项目使用的许可为 `PolyForm-Noncommercial-1.0.0`，拟保留许可文件与归属，评审本提案不构成发布授权。
