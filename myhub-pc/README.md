# MyHub 桌面端

纯本地化的网络存储媒体中心，基于 **Electron + TypeScript + React**。
同一套代码构建 Windows 10 1809+ 与 macOS 12+ 客户端，无服务端依赖。

需求与里程碑见 [`需求分析文档.md`](./需求分析文档.md)，任务拆分见 [`TODO.md`](./TODO.md)。
当前处于 **M0 工程脚手架**：浏览页、设置页、存储适配器（本地 / WebDAV / SMB）与通用框架已落地；
播放、阅读、浏览器、音乐（暂时不做）在后续里程碑实现。

## 环境要求

- Node.js **≥ 22.12**（Vite 8 / Vitest 5 要求；推荐 24 LTS）
- npm ≥ 10
- Windows：无额外工具；macOS：安装 Xcode Command Line Tools（打包 dmg 需要）

## 快速开始

```bash
npm install
npm run dev        # electron-vite 开发模式（主进程热重载 + 渲染层 HMR）
```

首次启动会在用户数据目录创建 SQLite、`settings.json`、日志与缓存目录。

## 常用脚本

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 开发模式 |
| `npm run start` | 以生产构建预览 |
| `npm run build` | 编译 main / preload / renderer 到 `out/` |
| `npm run typecheck` | 主进程与渲染层两套 `tsc --noEmit` |
| `npm run lint` | ESLint（含分层导入铁律） |
| `npm test` / `npm run test:watch` | Vitest 单测 / 监听模式 |
| `npm run test:coverage` | 单测 + 覆盖率门槛（`src/main` 纯函数 ≥ 70%） |
| `npm run icons` | 由 `build/icon-source.png`（与 iOS 同源）生成 `build/icon.png` / `icon.ico` / `icon.icns` |
| `npm run binaries` | 按清单下载 ffmpeg/ffprobe（LGPL）并校验 SHA256 |
| `npm run licenses` | 许可门禁：ffmpeg 非 GPL + npm 依赖白名单 |
| `npm run ci` | typecheck → lint → test+coverage → build → `electron-builder --dir` |
| `npm run package` | 构建安装包（NSIS / DMG） |
| `npm run package:dir` | 只产出未打包目录，便于冒烟测试 |

## 目录结构

```
src/
  main/                 # 主进程：全部业务能力
    app/                # 生命周期、路径、app:// 协议
    cache/              # 目录缓存（60s 新鲜期 + SWR）
    credentials/        # safeStorage 凭据库
    db/                 # SQLite 驱动、迁移、仓储
    ipc/                # 契约处理器、事件广播、withInvoke 包装
    services/           # 连接源、目录、缓存、连接测试状态
    settings/           # settings.json 原子写入与广播
    storage/            # Local / WebDAV / SMB 适配器与工厂
    utils/              # 日志、崩溃、异步工具
    window/             # 主窗口、启动窗、菜单
  preload/              # contextBridge 白名单 API（不暴露 ipcRenderer）
  renderer/             # 渲染层：仅 UI
    src/components/     # 侧边栏、弹窗、菜单、连接源、快捷键速查
    src/pages/          # 浏览页、设置页、占位页
    src/store/          # zustand 单 store
    src/theme/          # 设计令牌（亮/暗）
  shared/               # 主/渲染共用：IPC 契约、类型、偏好、快捷键、排序
tests/                  # Vitest（shared 纯函数 + main 纯逻辑）
scripts/                # 二进制下载、许可门禁、CI、图标生成
build/                  # 打包资源：图标、macOS entitlements
resources/              # extraResources（二进制与只读资源，不进 asar）
prototype/              # 页面原型（HTML/CSS，视觉与交互参照）
```

## 架构约束

- **main 承载业务，renderer 只做 UI**：窗口开启 `sandbox` + `contextIsolation`，禁用 `nodeIntegration`。
- renderer 只能通过 `window.myhub` 调用主进程，**不得 import Node / Electron**；main 不得 import React。
  两条规则由 ESLint `no-restricted-imports` 强制。
- IPC 频道以 `src/shared/ipc.ts` 为唯一真相；主进程用 `withInvoke` 统一把异常折叠为
  `{ ok, data | error }`，渲染层经 `lib/api.ts` 解包。
- `app://` 自定义协议仅开放 `resources/` 与缓存目录，路径规范化 + 前缀校验 + `realpath` 二次确认。

## 数据与缓存位置

| 内容 | Windows | macOS |
| --- | --- | --- |
| 数据（SQLite / settings / 日志 / 备份） | `%APPDATA%\MyHub` | `~/Library/Application Support/MyHub` |
| 缓存（缩略图 / 目录缓存） | `%LOCALAPPDATA%\MyHub\Cache` | `~/Library/Caches/MyHub` |

日志按天滚动、保留 7 份；数据库每日备份到 `backup/`、保留 7 份。

## 二进制与 LGPL 合规

ffmpeg / ffprobe / mpv **必须使用 LGPL 构建**，以独立可执行文件放在 `resources/bin/<platform>-<arch>/`，
不进入 asar，便于用户替换。

清单默认只提供 ffmpeg/ffprobe（mpv 官方预编译 CLI 为 GPL 构建，不随清单分发）；需要 Tier C
兼容层时，把自备的 LGPL mpv 放到同目录、装到 PATH，或用 `MYHUB_MPV_PATH` 指定路径。macOS 的
`mpv.app` 由代码自行定位。

```bash
# 按清单固定版本 + SHA256 下载
npm run binaries
# 升级 ffmpeg 版本时：先改清单里的带日期 URL，再回填哈希
node scripts/fetch-binaries.mjs --update-hashes
# 发布前门禁
npm run licenses
```

- 禁止 `--enable-gpl` / `--enable-nonfree`，因此**不做视频转码**（视频仅 `-c:v copy`）。
- 禁止 UnRAR / `node-unrar-js`，压缩包解压统一走系统 libarchive（`bsdtar`，Windows 为 `tar.exe`）。
- `npm run licenses` 会执行 `ffmpeg -version` 断言非 GPL，并校验 npm 依赖许可证白名单；
  带 `--require-binaries` 时二进制缺失也会失败。

替换二进制：把同平台 LGPL 构建覆盖到对应目录即可，无需重新编译应用。

## 打包发布

```bash
npm run icons       # 若尚未生成图标
npm run package     # Windows → release/*.exe；macOS → release/*.dmg
```

- Windows 使用 NSIS（可选安装目录、桌面快捷方式）。
- macOS 启用 hardened runtime，entitlements 见 `build/entitlements.mac.plist`（JIT、回环代理、网络客户端、用户选择目录）。
- 正式发布需配置签名证书；未签名构建仅用于本地验证。

## 测试

- `tests/shared`：快捷键匹配、排序、格式化、常量、IPC 契约。
- `tests/main`：日志脱敏与滚动、目录缓存、设置原子写入、存储路径穿越、错误映射、异步停滞超时。
- 覆盖率门槛在 `vitest.config.ts` 中限定 `src/shared` 与 `src/main` 纯函数模块。
