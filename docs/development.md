> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用 Tauri v2（Rust）+ React/Vite（pnpm）+ Go sidecar 架构，并随包内嵌经 `vendor-manifest.json` SHA-256 校验的官方 `Everything.exe` 与 `es.exe`。完整脚本清单以 `package.json` 为准，应用声明以 `fw-app.json` 为准。

如需自定义输出目录或多实例并行调试，先看 [dev/README.md](../dev/README.md) 与 [launch/README.md](../launch/README.md)。

## 常用开发与构建入口

```powershell
pnpm run vendor:check        # 校验随包 Everything 二进制 SHA-256
pnpm run tauri:dev           # 开发启动（前端端口按 launch/launch.local.json 对齐）
pnpm run build:backend       # 编译 Go sidecar
pnpm run build:ui            # backend + vite + resources
pnpm run build:app:dev       # 装配开发态程序目录
pnpm run build:app           # 装配正式态程序目录
pnpm run apps:version:check  # 校验版本号一致性
```

## 自动化验证

```powershell
go -C backend-go test ./...
cargo test --manifest-path src-tauri/Cargo.toml
pnpm exec tsc --noEmit
pnpm test
pnpm run smoke:runtime:dev
```

长期验证原子、全量闭环 `verify-all` 与测试数据生成器的说明见 [.dev-tools/README.md](../.dev-tools/README.md)；生成器用法与安全守则见 [.dev-tools/eucli-testdata/README.md](../.dev-tools/eucli-testdata/README.md)。

<!-- edm-dep: package.json @ 7da8e3efe560 -->
<!-- edm-dep: fw-app.json @ 92634ecd6e99 -->
