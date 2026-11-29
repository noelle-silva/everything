# cf-adapter（everything 契约 3 适配器）

基于 v5 Tauri 桌面应用统一契约 3 模板：提供依赖缓存隔离、正式产物构建与清理、隐藏式隔离实例启停与全量回归测试。

## 契约 3 子命令

`index.mjs`（由 `eucli-cf` 注入环境变量后运行，工作目录为当前分支工作树）：

| 子命令 | 作用 |
|---|---|
| `deps` | 按锁文件准备依赖（共享缓存 + 空间级 `node_modules` 快照） |
| `build` | 正式构建产物到 `EUCLI_CF_BUILD_DIR` |
| `start` / `health` / `stop` | 拉起、探活与停止隐藏式隔离实例 |
| `seed` | 基线数据（本应用不适用，返回 `not-applicable`） |
| `test` | 正式回归测试 |
| `package` | 真实 Release 编译并打出原始 ZIP（见下） |

前 7 个子命令保持 `{"status":"ok"}` 契约；`package` 面向 `eucli-run` 取制品字段，stdout **只写一行裸 JSON**，所有日志走 stderr：

```json
{"appId":"everything","version":"<x.y.z>","zipName":"<zip>","zipPath":"<绝对路径>","sha256":"<64位hex>","sizeBytes":12345,"stageDir":"<绝对路径>"}
```

`package` 的路径全部落在当前分支自己的 `EUCLI_CF_BUILD_DIR` 内：`release-cargo-target/`（真实 Release 编译目标目录）、`release-stage/package/`（装配目录）、`release-out/<appId>-<version>-windows.zip`（原始 ZIP）。它复用仓内 `scripts/lib/v5-app-packaging.mjs`、`scripts/lib/v5-app-artifact-validation.mjs` 与 `.fast-window-dev-protocol/fast-window-dev-tool.mjs` 的装配、校验与打包能力，与 `verify` 的快速档位（`fastVerify`）彻底隔离；`finally` 中清理工作树构建中间产物并还原行尾。

## `run-ephemeral.mjs`（临时分支隔离调度）

面向 `eucli-run.json` 的极薄调度脚本，只用 Node 内置模块，不写任何磁盘文件。它把耗时构建/测试放进 `eucli-cf` 开出的临时分支（`000-ephemeral/...`）执行，因此主源码树与 C 盘零写入。

| 子命令 | 作用 |
|---|---|
| `package` | 开 `000-ephemeral/pkg-<ts>-<pid>` 临时分支，在分支内执行 `index.mjs package`，成功时输出含 `branch` 字段的单行 JSON 且**不退役**；失败时立刻退役临时分支并退出码 1 |
| `package-cleanup [branch]` | 退役指定临时分支（仅接受 `000-ephemeral/pkg-` 前缀），未指定时退役 `status` 中全部临时打包分支，输出 `{"status":"ok","retired":[...]}` |
| `test` | 开 `000-ephemeral/test-<ts>-<pid>` 临时分支执行 `npm run test`，`finally` 中无条件退役 |

发布生命周期：`eucli-run run everything package` → `fw-release-protocol` 读取 `zipPath` 封装商店包并上传 → 无论成败自动 `eucli-run run everything package-cleanup -- <branch>`（`<branch>` 作为额外参数追加到命令末尾）销毁临时分支、工作树与运行区。

## 手工验证

```powershell
node .dev-tools/cf-adapter/run-ephemeral.mjs package           # 输出含 branch 的单行 JSON
node .dev-tools/cf-adapter/run-ephemeral.mjs package-cleanup <branch>
node .dev-tools/cf-adapter/run-ephemeral.mjs package-cleanup   # 清理全部残留临时打包分支
```
