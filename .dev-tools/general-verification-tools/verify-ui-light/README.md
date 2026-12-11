> 归属：[长期验证原子](../README.md)

# verify-ui-light：轻量快检档界面自动化验收

以 `eucli-inst` 租约托管 Go 侧车与 Vite 开发服务器，用无头 `playwright-cli` 驱动真实页面完成核心交互与持久化回环。所有运行数据只落在租约目录，零桌面弹窗、零源码工作区污染。

## 用法

```text
# 外层：现场把最新 Go 侧车编译到系统临时目录，托管运行后自动清理
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs

# 外层：复用已有侧车
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs --backend-exe <path>

# 内层：由外层脚本经 eucli-inst 注入 EUCLI_INST_* 后运行（不手工直调）
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs --inner
```

外层通过 `eucli-inst run --manifest launch/eucli-inst.toml --var backend_exe=...` 托管进程树，内层在 `EUCLI_INST_EVIDENCE_DIR` 工作：

1. 开发桥接端点 `GET /__everything_dev_endpoint`：200、`Cache-Control: no-store`、`ws://127.0.0.1:`、token 非空、`dataDir` 与租约同址；
2. 真实本机 WebSocket 控制面回环：`everything.health`、`everything.setup.get`（`configured=false` 且实例名包含租约实例标识）、`access.createKey` → `load` → `deleteKey` 且校验落盘于租约 data 目录；
3. 无头 `playwright-cli` 打开页面（1280×800），等待 `.everything-app`、TopBar 与 `SetupConsentDialog` 就绪；
4. `reload` 后重新安装异常监听，断言仍为同一健康就绪态；
5. `console error` 与页面未捕获异常均为 0，保存 `ui-light-verified.png`（> 1KB）与 `verify-ui-light.report.json`。

所有等待均为带超时上限与失败诊断的条件轮询，未使用盲目 sleep。

## 外层硬核验

- `eucli-inst` 退出码为 0、输出包含 `protect: clean` 与内层 PASS 标记；
- `eucli-inst ls --json` 确认本次租约已彻底回收；
- evidence 目录中的截图 > 1KB、报告 `ok: true`。

侧车编译产物在 `os.tmpdir()` 下现场创建并在 `finally` 中清理，绝不写入源码树。
