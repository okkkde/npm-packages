# okkkde/npm-packages

这里集中维护多个独立版本的 npm 包。根项目仅管理开发工具，禁止发布。所有成员共享一个 [pnpm 锁文件](pnpm-lock.yaml)。

## 快速开始

使用 Node.js 26.12.0、pnpm 12.31.0 和 Git 2.33 以上版本。使用 fnm 时可在根目录运行 `fnm use` 选择已安装的 Node.js。

```sh
pnpm install --frozen-lockfile
pnpm run check
```

所有命令均在根目录运行，完成后自动退出。尚无成员时，构建和测试会显示没有匹配项目。推送到 main 或提交 PR 时，GitHub Actions 会做冻结安装并执行检查。

| 命令                                        | 用途                                                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `sh scripts/check-task-env.sh`              | 查看本机工具路径和版本                                                                             |
| `pnpm run toolchain:check`                  | 检查工具版本。可选环境变量 `TOOLCHAIN_STRICT` 默认为 0，版本不符时告警，CI 设置为 1 并在不符时失败 |
| `pnpm run format` / `pnpm run format:check` | 用 Prettier 格式化或只检查。VS Code 推荐扩展也支持保存时格式化                                     |
| `pnpm run build` / `pnpm run test`          | 按依赖顺序运行成员中已有的对应脚本，产物位置由成员确定                                             |
| `pnpm run check`                            | 依次检查格式、构建并运行测试                                                                       |
| `pnpm -r list --depth -1`                   | 查看工作区成员                                                                                     |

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

## 版本管理

[Changesets 配置](.changeset/config.json) 以 main 为基线，各包独立升版。引入可发布包后，用 `pnpm exec changeset` 记录受影响的包和变更说明，用 `pnpm exec changeset status` 查看计划。准备版本时在干净工作树运行 `pnpm exec changeset version` 和 `pnpm install --lockfile-only`，审阅版本、CHANGELOG 和依赖范围。

当前未配置自动发布。首次发布前需确认 npm 作用域权限、registry 和访问级别。Changesets 默认使用 restricted，保留 private 标记的包不会发布。

## 术语表（Glossary）

目前没有项目专用术语。

| 中文术语 | 英文术语（English Term） | 缩写 | 定义与使用边界 |
| -------- | ------------------------ | ---- | -------------- |
