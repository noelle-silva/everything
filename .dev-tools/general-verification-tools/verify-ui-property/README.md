> 归属：[长期验证原子](../README.md)

# verify-ui-property：界面级随机属性探索

以固定种子的 Mulberry32 伪随机序列驱动无头 `playwright-cli`，在 `eucli-inst` 隔离租约内对真实页面连续执行多步安全交互，并在每步之后校验硬不变量。同一颗种子与同样的步数必然产生同样的动作轨迹，失败可以精确复现。

## 用法

```text
# 外层：默认种子 20261210、24 步；现场编译最新 Go 侧车到系统临时目录，结束后清理
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs

# 外层：指定种子与步数（seed 为安全整数，steps 为 1..500）
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261211 --steps 40

# 外层：复用已有侧车
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --backend-exe <path>

# 内层：由外层经 eucli-inst 注入 EUCLI_INST_* 后调用（不手工直调）
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --inner --seed <seed> --steps <steps>
```

非法参数（未知选项、非整数种子、越界步数）立即以非 0 退出。外层通过 `eucli-inst run --manifest launch/eucli-inst.toml --var backend_exe=...` 托管进程树，运行数据只落在租约目录。

## 动作空间

| 动作 | 权重 | 行为 |
| --- | --- | --- |
| `focus_consent_button` | 5 | 仅聚焦授权按钮，绝不点击触发 `everything.setup.enableGlobal` |
| `press_tab_or_escape` | 4 | 按下 `Tab` 或 `Escape`（由同一伪随机序列决定） |
| `resize_viewport` | 3 | 在几组安全视口尺寸之间切换 |
| `check_ws_health_or_access_roundtrip` | 2 | 读取开发桥接端点并完成一次真实 WebSocket `everything.health` 往返 |
| `reload_page` | 1 | 重载页面；最低权重，重载后重新安装异常监听 |

全部动作不写入应用持久状态，不触发全局索引授权，也不触碰宿主机生产 Everything 服务。

## 逐步骤硬不变量

每一步交互后立即校验：

1. 页面未捕获异常与 `console error` 均为 0；
2. `.everything-app`、TopBar（`.everything-topbar`）与 `SetupConsentDialog`（`[role=dialog]`）保持挂载，授权按钮可用，且不存在 `.everything-error-card` 报错态；
3. `reload_page` 后页面恢复同一就绪态且异常为 0。

所有等待均为带超时上限与失败诊断的条件轮询，未使用盲目 sleep。

## 故障复现

任一步违背不变量时，内层会立即：

- 截取故障截图 `ui-property-failure.png`；
- 写出 `verify-ui-property.report.json`，包含 `seed`、`failedStep`、完整 `trace` 与 `reproduceCommand`；
- 向 stderr 打印可直接复现的外层命令，并以非 0 退出。

按报告中的 `seed` 与 `steps` 重新执行同一条命令即可得到完全相同的动作轨迹。全部通过时留存终态截图 `ui-property-final.png`（> 1KB）与 `ok: true` 的报告。

## 外层硬核验

- `eucli-inst` 退出码为 0、输出包含 `protect: clean` 与内层 PASS 标记；
- `eucli-inst ls --json` 确认本次租约已彻底回收；
- 报告 `ok: true` 且 `seed` / `steps` 与外层参数一致，`trace` 长度等于步数；
- 终态截图 > 1KB。

侧车编译产物在 `os.tmpdir()` 下现场创建并在 `finally` 中清理，绝不写入源码树。
