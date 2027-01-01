## Why

Vue、React 和原生微信小程序复用的超文本传输协议（Hypertext Transfer Protocol, HTTP）`Date` 响应头只给出整秒，已有浏览器轨迹的首值慢了 985 毫秒，页面恢复相对隐藏前只新增 −0.7 毫秒偏差。业务若已有毫秒时间戳（Timestamp），应能在一次绑定中直接使用，只有整秒时则可尝试从同一来源的后续响应估算边界。

## What Changes

- 四个入口共同导出纯类型 `ServerTimeSyncOptions`。网页 `serverTime.syncByAxios(client, options?)` 和微信 `serverTime.syncByWxRequest(options?)` 共用可选的 `timestampHeader` 与 `getTimestampFromBody`。可不配、单配或同时配。每份可观测响应至多采纳一次，依次选择有效毫秒头、同步选择函数从 `res.data` 提取的毫秒数、标准 `Date`。不新增 `syncByBody`。
- Axios 只处理成功响应。微信未配置正文时沿用任务的头事件，配置后只取最终成功响应。保留业务回调（Callback）、取消和任务身份。等价配置复用，冲突或非法配置抛出 `TypeError`，微信环境无法安装时仍返回 `undefined`。
- 不增加请求或定时器。按可辨认来源分别处理有发送界限和仅知接收时刻的样本。保留首份 `Date` 的单次估值，跨秒后根据新增约束修正偏移量（Clock Offset）。毫秒分辨率不保证准确，未知延迟的毫秒不能抢占受保护的较强结果。
- **BREAKING**。拟删除根及 `/vue` 的 `syncByAxiosResponse` 具名导出、Vue 钩子（Hook）在浏览器和服务端的同名成员以及 `UseServerTimeReturn` 对应字段。旧包仅作参考。业务可改用一次自动绑定，或只在客户端安全取头后调用 `syncByHeaders`，已知毫秒可用 `syncByTimestamp`。两种手动方法签名不变，迁移须自行隔离读取异常，不能把布尔返回值当成原响应，也不能在服务端渲染（Server-Side Rendering, SSR）时写共享时钟。
- **BREAKING**。无配置的绑定仍能调用，但自动通道遇到可见的 `Age`（包括 0）、已知缓存或超时样本会拒采。已知请求耗时和自动提交前滞留分别须小于 1000 毫秒。保护期间，较差自动结果与手动 `Date` 不能覆盖较强估值。拟用 30 秒固定窗口，过期后只接受符合顺序要求的新样本。显式毫秒仍可同值或调低。持续慢网可能始终没有实时校准。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `server-time` 覆盖入口和类型、校时与可信状态、时钟推进与重入（Reentrancy）、网页共享、Axios 绑定、微信任务及新增的采样和质量约束。微信页面订阅契约不变。

## Impact

- OpenSpec: required。公开导出、配置、错误、时序和旧调用行为都会改变。预计影响 `packages/use-server-time/src/{core,browser,axios,web,vue,react,miniprogram}/` 及入口文件，根 `tests/use-server-time/`、根与成员说明、`.changeset/`。不改后端、源仓库、运行依赖、构建入口或部署。未授权实施。
- 基线 `315d644fe51dae3a6edc9477e30a8bdf1b8803b8` 无活跃变更。按能力、要求、场景、接口、配置、路径与变更名检索，完整核对 `openspec/specs/server-time/spec.md` 和唯一相关归档 `2027-01-01-add-use-server-time` 的提案、设计、增量规格和任务。保留四入口隔离、按需订阅及旧回调防护。旧助手、微信只听头和自动样本覆盖规则的变化详见[设计](design.md)。
- External-Skill: exempt。已查 `skills/*/SKILL.md`、两级 README、包清单、构建与分发配置。目标项目没有对外技能或相应分发约定，`.agents/` 仅有项目配置，无误置技能。旧源包的 Vue 使用说明不作为本包分发入口。
- README-Glossary: verified。主规格和根说明的项目私域术语表均为空。归档及两级说明中的偏移、采样、保护期和重入均为通用概念，选项及导出名为代码标识符。本次不引入项目私域概念或映射。
- 拟单独记录主版本变更（Major Changeset），保留已有 `minor`。按最高级合并，预计首次版本计划由 `0.1.0` 变为 `1.0.0`，须在实施时核对，当前仍为 `0.0.0`。本次仅审阅本提案、[设计](design.md)、[增量规格](specs/server-time/spec.md)及[任务](tasks.md)，不升版、不提交、不推送、不发布。
