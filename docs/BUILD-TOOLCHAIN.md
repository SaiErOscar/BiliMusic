# BiliMusic 构建工具链

> 本文记录构建 Rust（Tauri 2）桌面客户端所需的工具链位置、系统依赖与常用命令。Electron 版构建只需要 Node.js 20+。

## Windows（Rust / Tauri 2）

- **工具链固定位置：`D:\rust`**（**永久保留供调试用，不要删除或移动**）
  - `D:\rust\cargo`：cargo
  - `D:\rust\rustup`：rustup
  - `D:\rust\mingw64`：GNU 工具链（`gcc` / 链接器等）
- 链接器配置：`D:\rust\cargo\config.toml`（GNU 工具链链接器）
- 本地构建使用该 GNU 工具链；CI 的 `build-rust-windows` 在 `windows-latest` 上用 MSVC 工具链构建 NSIS 安装包（见 `.github/workflows/build.yml`）。
- NSIS 安装包美化资源：`src-tauri/nsis/`（`installerIcon.ico` / `uninstallerIcon.ico` / `installerSidebar.bmp` / `headerImage.bmp`）
- 应用 / 窗口 / 托盘主题图标：`src-tauri/icons/` 与 `src-tauri/icons/themed/`

常用命令（在仓库根目录）：

```
npm ci
npm run build
npx tauri build --bundles nsis                                    # 按需 ffmpeg 变体
npx tauri build --bundles nsis --config src-tauri/tauri.ffmpeg.conf.json  # 含 ffmpeg 变体
```

含 ffmpeg 变体要求 `src-tauri/ffmpeg/ffmpeg.exe` 存在（CI 会从 `node_modules/ffmpeg-static/ffmpeg.exe` 复制）。

## Linux（Rust / Tauri 2）

- **工具链位置：`~/.cargo`**（`cargo` / `rustc`）
- **crates 镜像**：`rsproxy.cn`，配置在 `~/.cargo/config.toml`
- **系统依赖**（Tauri 2 / WebKitGTK 4.1）：

```
sudo apt-get update
sudo apt-get install -y \
  libwebkit2gtk-4.1-dev \
  libgtk-3-dev \
  libsoup-3.0-dev \
  librsvg2-dev \
  libayatana-appindicator3-dev \
  libxdo-dev
```

常用命令（在仓库根目录）：

```
npm ci
npm run build
npx tauri build --bundles deb
npx tauri build --bundles appimage
```

说明：

- Tauri 2 会自动合并仓库里的 `src-tauri/tauri.linux.conf.json`（`deb` + `appimage` 目标、图标、分类与描述）。
- CI 的 `build-rust-linux` 将产物重命名为 `BiliMusic-Setup-<version>-x64-rust-linux.deb` / `.AppImage`，避免与 Electron 版 `BiliMusic-<version>-amd64.deb` 冲突。
- AppImage 打包需要从 GitHub 下载 linuxdeploy / AppRun 工具链，CI 中为 best effort：失败不阻断 deb 发布。
- Rust 版 Linux 产物不内置 ffmpeg（按需下载）；应用内更新在 Linux 上不做静默安装，检测到新版本后打开 GitHub Release 页由用户手动下载。
- Rust 版支持 Windows + Linux，**不做 macOS**。

## 通用

| 项目 | 要求 / 命令 |
| --- | --- |
| Node.js | 20+（CI 使用 24） |
| 前端 + Electron 主进程构建 | `npm run build`（输出 `dist/` 与 `dist-electron/`） |
| Electron 安装包 | `npm run electron:build`；按需 ffmpeg 版设 `BILIMUSIC_FFMPEG_MODE=ondemand` |
| Rust 类型检查 | `cd src-tauri && cargo check` |
| Rust 版渲染层 | 复用 `dist/`，由 `src-tauri/src/shim.js` 注入 `window.electronAPI` 兼容层 |
