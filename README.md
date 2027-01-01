# okkkde/npm-packages

这里集中维护多个独立版本的 npm 包。根项目仅管理开发工具，禁止发布。所有成员共享一个 [pnpm 锁文件](pnpm-lock.yaml)。

## 快速开始

使用 Node.js 26.12.0、pnpm 12.31.0 和 Git 2.33 以上版本。使用 fnm 时可在根目录运行 `fnm use` 选择已安装的 Node.js。

```sh
pnpm install --frozen-lockfile
pnpm run check
```

所有命令均在根目录运行，完成后自动退出。尚无成员时，构建和测试会显示没有匹配项目。推送到 main 或提交 PR 时，GitHub Actions 会做冻结安装并执行检查。

| 命令                                                           | 用途                                                                                               |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `sh scripts/check-task-env.sh`                                 | 查看本机工具路径和版本                                                                             |
| `pnpm run toolchain:check`                                     | 检查工具版本。可选环境变量 `TOOLCHAIN_STRICT` 默认为 0，版本不符时告警，CI 设置为 1 并在不符时失败 |
| `pnpm run format` / `pnpm run format:check`                    | 用 Prettier 格式化或只检查。VS Code 推荐扩展也支持保存时格式化                                     |
| `pnpm run lint`                                                | 运行 ESLint 检查（含严格 TypeScript AST/类型感知规则）                                             |
| `pnpm run type-check`                                          | 对成员包各构建目标及根测试执行 TypeScript 类型检查                                                 |
| `pnpm run build` / `pnpm run test`                             | 按依赖顺序运行成员中已有的对应脚本，产物位置由成员确定                                             |
| `pnpm run test:server-time`                                    | 运行 `@okkkde/use-server-time` 的 Vitest 单元与集成测试（位于根 `tests/use-server-time/`）         |
| `pnpm run test:browser`                                        | 运行 Playwright 真实 Chromium 回归测试（含前台、冻结与 370 秒后台节流恢复）                        |
| `pnpm run check`                                               | 依次执行格式检查、lint、类型检查、构建与测试                                                       |
| `pnpm -r list --depth -1`                                      | 查看工作区成员                                                                                     |
| `node tests/use-server-time/consumers/run-consumers.mjs`       | 在工作区外使用 `pnpm pack` 候选包验证公开入口、依赖隔离、声明解析与微信模拟复制                    |
| `node tests/use-server-time/consumers/run-wechat-devtools.mjs` | 使用真实候选包驱动微信开发者工具执行 `build_npm` 并实测高低基础库行为与调试警告                    |

## 工作区成员

| 包名                                                            | 路径                       | 说明                                                             |
| --------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------- |
| [`@okkkde/use-server-time`](packages/use-server-time/README.md) | `packages/use-server-time` | 跨端服务器时间估算工具，支持原生微信小程序、Vue 3 与 React 18/19 |

### 服务器时间接入与升级

Vue 和 React 在客户端拆包前调用一次 `serverTime.syncByAxios(client, options)`，微信在应用启动时调用 `serverTime.syncByWxRequest(options)`。配置类型为 `ServerTimeSyncOptions`。省略配置只看 `Date`，也可单配或同时配置 `timestampHeader` 和 `getTimestampFromBody`。每份响应最多采纳一次，依次尝试毫秒头、正文毫秒值和 `Date`。同源跨秒采样复用已有请求，不保证固定误差。

**内部版本迁移**。根入口、`/vue` 和 Vue 钩子移除 `syncByAxiosResponse`。优先改用上述绑定，单次处理见[配置示例与迁移指南](packages/use-server-time/README.md)。服务端渲染时不要写共享时钟。即使沿用无配置调用，自动校时也会跳过可见 `Age`、已知缓存或超时的样本，并保护已采纳的较强结果。

该包尚未公开发布，内部快速开发阶段的变更按 `patch` 记录。

## 添加包

[工作区](pnpm-workspace.yaml) 自动发现 `packages/*`。例如创建一个暂不发布的成员：

```sh
mkdir -p packages/example
echo '{"name":"@okkkde/example","version":"0.0.0","private":true}' > packages/example/package.json
pnpm exec prettier --write packages/example/package.json
pnpm install
pnpm -r list --depth -1
```

将示例名换成唯一包名。源码放在成员目录，测试放在根目录的 `tests/example/`。成员可按需提供 build 和 test 脚本，单包构建用 `pnpm --filter @okkkde/example run build`。内部依赖使用 `workspace:^` 等范围。提交成员清单和更新后的根锁文件。

## 版本管理与发布

各包独立升版。根项目和 `private: true` 成员不会上传 npm。GitHub 仓库公开不会自动改变包的访问级别。

1. 在 `packages/*` 的成员清单中填写唯一包名、版本、入口和分发文件。准备发布时移除 `private: true`，公开包显式设置 `publishConfig.access` 为 `public`。带作用域的包默认沿用 [Changesets](.changeset/config.json) 的 `restricted`，无作用域的包必须明确公开。仅支持官方 npm registry。
2. 运行 `pnpm exec changeset` 选择包和版本增量，用 `pnpm exec changeset status` 核对计划。将变更集连同代码、成员清单和锁文件提交到业务 PR。首次从 `0.0.0` 开始时，minor 对应 `0.1.0`，major 对应 `1.0.0`。
3. 合入 main 后，[Prepare versions](.github/workflows/version.yml) 检测待消费的变更集，无变更时跳过。它在隔离副本生成版本、依赖、CHANGELOG 和 `.github/npm-release.json`，维护 `release/version-update` 到 main 的唯一版本 PR。保留自动生成的分支与正文标记。版本 PR 会从基线重算并比对完整 Git 树。
4. **合并版本 PR 将触发正式发布。** [Release npm packages](.github/workflows/release.yml) 校验原 PR、合并提交和版本清单。[交付工作流](.github/workflows/deliver.yml) 在无发布凭据的容器中按原提交检查、构建并打包。请保持产物可复现。只有计划内的包按运行时依赖顺序上传，临时归档留在本次执行器，不作为公共附件。
5. 稳定版先使用 `candidate`，校验 npm 返回的归档摘要后推进 `latest`。预发布使用 `beta`。已存在的更高渠道版本保持不变。每个确认成功的成员创建独立的 `完整包名@版本` 标签和 GitHub Release，附该版本的 SHA-512 校验文件。即使 npm 包为 restricted，仓库中的包名、版本和变更说明仍然公开。

### 凭据与首发

| 凭据               | 使用范围                                                                              |
| ------------------ | ------------------------------------------------------------------------------------- |
| `VERSION_PR_TOKEN` | 组织 Actions Secret，专用于受管版本分支和 PR，需要 Contents 和 Pull requests 读写权限 |
| `NPM_TOKEN`        | 组织 Actions Secret，用于受限包读取及 npm 策略允许的认证回退。不得写入仓库            |
| `GITHUB_TOKEN`     | GitHub 自动提供，仅创建标签、Release 的作业有仓库内容写权限                           |

在 Actions 中选择 **Prepare versions → Run workflow**，分支选 main，保持 `preflight` 勾选。预检仅检查 GitHub 仓库访问、PR 读取和 npm 登录身份，不写入版本，也无法证明某个包具备发布权限。取消勾选可重新维护版本 PR。

在 npm 的包设置中为 `okkkde/npm-packages` 配置 [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)，调用工作流为 `release.yml`，由 `deliver.yml` 执行发布，允许发布和管理 dist-tag。首次建包尚无可信发布者时，仅在账号和包策略允许时使用细粒度令牌。若策略需要暂存发布及人工审批，先由维护者完成首发授权，流水线不会绕过审批。

### 失败恢复

在 **Release npm packages → Run workflow** 选择 main，填写已合并版本 PR 编号和原合并提交的完整 40 位 SHA。先检查失败步骤，确认上传结果不明的版本已能查询。工作流从原提交重新构建，核对 npm 的 `dist.integrity`，相同内容复用，冲突停止。部分失败时已成功的包保留，依赖未就绪的包等待补发。不要手工升版、移动标签或用普通 PR 补发。

若要暂停发布，在 Actions 中禁用 **Release npm packages**，同时检查仍在执行的任务。恢复后按原 PR 和提交补发。可分别运行 `node --test tests/release/*.test.mjs` 和 `actionlint` 检查发布逻辑与工作流，二者均不执行真实发布。

## 术语表（Glossary）

目前没有项目专用术语。

| 中文术语 | 英文术语（English Term） | 缩写 | 定义与使用边界 |
| -------- | ------------------------ | ---- | -------------- |
