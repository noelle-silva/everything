# Everything

Fast Window v5 registered app for packaged voidtools Everything search.

## Runtime Model

- The app packages official `Everything.exe` and `es.exe` under `vendor/everything/windows-x64/`.
- Build and runtime validation use `vendor-manifest.json` sha256 entries.
- Runtime settings, database and setup state are written under the app data directory.
- Development and release builds use separate app-owned Everything identities so both packages can coexist.
- Development global indexing uses `fast-window-everything-dev` and `Everything (fast-window-everything-dev)`.
- Release global indexing uses `fast-window-everything-release` and `Everything (fast-window-everything-release)`.
- Each channel validates its own service root and fails fast on runtime path mismatches.
- Search runs through the packaged `es.exe` against the app-owned global Everything instance.

## 多开

同一台机器同时跑多份互不干扰，见 [launch/README.md](launch/README.md)。
把编译产物、发版包放到别处开发见 [dev/README.md](dev/README.md)。开发启动用 `pnpm run tauri:dev`，前端开发服务器端口按启动配置对齐。

## Build

```powershell
pnpm run vendor:check
pnpm run build:ui
pnpm run build:app
pnpm run build:app:dev
```

## Registration

Register the staged app entry executable from:

```txt
dist-app/v5-windows/package/everything.exe
```

For dev registration use:

```txt
dist-app/v5-windows-dev/package/everything.exe
```

## Verification

```powershell
pnpm run vendor:check
pnpm run smoke:runtime
cd backend-go; go test ./...
pnpm exec tsc --noEmit
cargo check --manifest-path src-tauri/Cargo.toml
```
