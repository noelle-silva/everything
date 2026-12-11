> 归属：[长期验证原子](../README.md)

# verify-desktop-silent：完整静默实机档验收

在租约临时目录复制一份独立桌面应用，注入隔离 `launch.local.json`，以 `--fw-launched --fw-action hide` 静默启动真实 Tauri 客户端与 WebView2 远程调试端口，完成 Win32 静默隐藏窗口、真机 CDP、运行时断言与退出后回收的硬验收。

## 用法

```text
# 外层：探测 dist-app/v5-windows/package 与 dist-app/v5-windows-dev/package
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs

# 外层：缺包时构建含多实例隔离修复的开发包
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --build-if-missing

# 外层：指定应用包目录
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --app-dir <dir>

# 内层：由外层脚本经 eucli-inst 注入 EUCLI_INST_* 后运行（不手工直调）
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --inner
```

应用包必须同时包含 `everything.exe`、`everything-backend.exe` 与 `vendor/everything`。外层通过 `eucli-inst run --manifest launch/eucli-inst-desktop.toml --var app_dir=...` 托管拉起。

## 内层验收项

1. `http://127.0.0.1:<cdpPort>/json/version` 与 `/json/list` 出现 `http://tauri.localhost` 或 `http://127.0.0.1` 应用页面目标；
2. Win32 隐藏窗口硬验收：PowerShell + `user32.dll` `EnumWindows` / `IsWindowVisible` / `GetClassName` 确认租约 `app/everything.exe` 可见应用窗口为 0（排除 `Tao Thread Event Target`、`IME`、`MSCTFIME UI`），`Tauri Window` 不可见，`MainWindowHandle` 为 0 或仅指向基础设施窗口；
3. 真机 CDP 接入：优先 `playwright-cli attach --cdp`，失败自动回退 `chrome-devtools`，`finally` 执行 `detach` / `stop`；
4. `typeof window.__TAURI_INTERNALS__ === 'object'`，`.everything-app` 与 `SetupConsentDialog` 就绪且无 `.everything-error-card`；
5. `msedgewebview2.exe` 进程命令行指向本次租约 data 目录；
6. `console error` 与未捕获异常均为 0，留存截图与 `verify-desktop-silent.report.json`。

## 外层硬核验

- `eucli-inst` 退出码为 0、输出包含 `protect: clean` 与内层 PASS 标记；
- `eucli-inst ls --json` 确认租约已回收；
- Windows `Win32_Process` 查询确认 `app/` 路径与租约 data 目录相关残留进程为 0；
- TCP 探针确认 CDP 端口已关闭不可建连；
- 报告 `ok: true` 且窗口 / 运行时断言全绿。

`launch/eucli-inst-desktop.toml` 会把隔离实例名透传到 `launch.local.json`，因此绝不影响宿主机已运行的生产 Everything 服务。
