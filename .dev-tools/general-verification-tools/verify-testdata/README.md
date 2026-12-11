> 归属：[长期验证原子](../README.md)

# verify-testdata：测试数据生成器真机端到端验收

把 `eucli-testdata` 生成的数据灌入 `eucli-inst` 命名租约，拉起真实编译的 `backend-go` 本地侧车与 `dev-web` 轻量托管实例，经真实 WebSocket IPC 逐项核验隔离实例名、外部访问密钥与 setup 服务名；再用冻结异常样本对真实侧车做反证，最后验证 `clean` 的安全回收、非生成器目录拒绝与源码零污染。

## 前置条件

- Node 22+（使用原生全局 `WebSocket`）；
- Go 工具链可执行 `go -C backend-go build`；
- `eucli-inst-server` 正在运行，`eucli-inst` 已在 PATH 中；
- 仓库依赖已安装（`dev-web` 托管需要 `node_modules/vite`）。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

全部检查通过时退出码为 `0`，逐项打印 `PASS` 与最终汇总；任一失败以 `1` 退出并打印失败原因。

## 场景 A：真实租约 + 真实本地侧车 IPC

1. 现场编译最新 `backend-go` 侧车到系统临时目录（`os.tmpdir()` 下独立目录，结束时彻底清理）。
2. 以唯一命名租约申请 `eucli-inst` 隔离目录，读取 `lease.dirs.data` 与 `lease.instance`，向 `data` 目录写入两批测试数据：
   - `--channel dev --instance <lease.instance> --preset access-ready`；
   - `--append --channel dev --instance <lease.instance> --topics custom-inject --custom-json '{"keys":[{"name":"td-injected-e2e","key":"td-ev-key-injected-e2e"}]}'`。
3. 通过 `eucli-inst up` 拉起 `dev-web` 轻量托管实例，读取 `http://127.0.0.1:<port.web>/__everything_dev_endpoint` 取得侧车 WebSocket 地址、会话令牌与 `dataDir`。
4. 按 `backend-go/protocol.go` 的真实帧协议逐项断言：
   - `everything.health`：`channel === "dev"`，`setup.instanceName` 精确等于 `fast-window-everything-dev-<lease.instance>`，且绝非 `fast-window-everything-release` 或 `fast-window-everything-dev`；
   - `everything.access.load`：完整读出 `access-ready` 与 `custom-inject` 生成的全部密钥，`port === 0`、`listening === false`、`listeningPort === 0`；
   - `everything.setup.get`（严格只读）：`state.instanceName` 与 `state.serviceName` 均为本次租约派生值，`configured === false`。
5. `eucli-inst down` 后断言 `protectReport.clean === true`，释放租约后断言 `eucli-inst ls --json` 不含本次租约。

## 场景 B：冻结异常样本反证与 `clean` 回收

1. 在系统临时目录运行 `eucli-testdata generate --topics corrupt-and-legacy --channel dev --instance td-corrupt-<pid> --json`，断言 3 个变体目录与 6 个文件全部生成。
2. 以 `FW_APP_DATA_DIR=<tmp>/corrupt-access`、`FW_EVERYTHING_CHANNEL=dev`、`FW_EVERYTHING_INSTANCE=<隔离名>`、`FW_APP_PACKAGE_DIR=<仓库根>` 启动真实侧车，断言 `everything.access.load` 显式返回「读取外部访问配置失败」，且原损坏字节未被静默覆盖。
3. 以同一套隔离环境启动 `invalid-port` 样本，断言 `everything.access.load` 的 `port` 归一化为 `0`、`listening === false`、`keys` 为空。
4. 静态核验 `corrupt-meta` 的 `_meta.json` 保持截断非法 JSON。
5. 执行 `eucli-testdata clean --out <tmp> --json`，断言 `ok: true`、`removed: true` 且目录彻底消失；再对普通目录执行同一命令，断言以退出码 `1` 拒绝且文件保持原样。

## 收尾与零污染

- 命名租约在 `finally` 中保证 `down` 与 `lease release`，即使中途失败也不残留实例；
- 临时侧车与临时样本目录全部落在 `os.tmpdir()`，`finally` 中递归删除；
- 运行前后比对 `git status --porcelain=v1 --untracked-files=all`，断言源码工作区零变化；
- 验收全程只调用 `everything.setup.get`：绝不调用 `everything.setup.enableGlobal` 或 `everything.runtime.restart`，绝不启动、停止或卸载宿主机任何 Everything Windows 服务。
