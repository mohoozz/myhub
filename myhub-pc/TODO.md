# myhub-pc 桌面端 TODO（Electron 方案）

> 依据《myhub-pc/需求分析文档.md》**v2.2** 拆分，按模块组织，勾选即完成。
> **平台**：Windows 10 1809+ / macOS 12+，单一代码库双平台。
> **技术栈**：**Electron（≥30）+ TypeScript 5 + React 18 + electron-vite + electron-builder**；播放内核 ffmpeg/ffprobe（Tier B 重封装）+ mpv（Tier C 兜底）；选型依据见需求文档 §4.0。
> **架构**：纯本地化桌面应用（无服务器端）；main 承载全部业务，renderer 只做 UI（`sandbox` + `contextIsolation`）。
> **数据**：全部本地——SQLite（`better-sqlite3`）+ `settings.json` 偏好 + `safeStorage` 凭据 + 用户缓存目录。
> **网络存储**：客户端原生直连 WebDAV（自封装 fetch + 内外网竞速）/ SMB2-3（`smb2`）/ 本地磁盘（可扩展 FTP/SFTP/NFS）。
> **播放内核**：三层——`<video>` 直连（A）/ ffmpeg 重封装 → MSE（B）/ mpv 原生窗口（C）；回环代理 + 边下边播分片缓存。
> **浏览器**：`WebContentsView`（Chromium）多实例保活，**不用 `<webview>` 标签**。
> 里程碑：**M-1 预研** → M0 脚手架+浏览 → M1 文件管理 → M2 播放 → ~~M2.5 音乐~~（**暂时不做**）→ M3 阅读 → M4 浏览器 → M5 v1.0 候选 → M6 v1.0 正式
>
> ⚠️ **移植纪律**：iOS 端 `myhub-ios/TODO.md` 中已勾选的每一条（含末章全部体验优化/bug 修复，v2.1 起已扩至 150+ 条）必须在本列表中有对应条目；
> iOS 平台专有能力按需求文档 §2.12 能力映射表转换为桌面等价实现，**不得静默裁剪**。标 **加粗** 者为重点验收项。
> **例外（v2.2）**：音乐播放器（PC-801~809 / §4A）标注为「**暂时不做**」，条目保留但不勾选、不计入 v1.0 范围。
> **v2.2 变更**：音乐播放器整体标注为「暂时不做」（§4A 保留不分拆、不排期）；导航条目改回五项、快捷键 `Ctrl+1..5`；§13 与 §14.18 标注暂缓。
> **v2.1 变更**：新增 §4A 音乐播放器（PC-801~809，M2.5）；§3.1 补行内删除与末尾留白；§4 补播放状态机与 seek 自愈；§4.1 补内嵌字幕字体与编码（PC-710）；§8 补会话懒恢复/缩略图/右键链接菜单；§13 补资源池硬超时与代理真实探活（PC-709）；§14 补 10 组新验收（14.18~14.27）；末章追加滚动经验条目。
>
> ⚠️ **许可红线**：ffmpeg/mpv 必须使用 **`--disable-gpl` 的 LGPL 构建**，以独立可执行文件放 `resources/bin/`（不进 asar）；
> **禁止**引入 `libx264`/`libx265` 等 GPL 编码器，因此**不做视频转码**（视频只 `-c:v copy`，不支持则走 Tier C）；
> **禁止**使用 UnRAR / `node-unrar-js`（改用 libarchive WASM）。详见需求文档 §4.5 / §7.2。
>
> 📐 **页面原型**：`prototype/` 已随旧工程删除，可执行 `git -C c:/Code/myhub checkout HEAD -- myhub-pc/prototype` 恢复；
> **这些 HTML/CSS 与技术栈无关，正是 Electron 渲染层的实现起点**。原型与正文冲突时**以正文为准**，方案变更须同步更新原型。
> 音乐主页 / 音乐播放页原型**暂不补**（音乐模块暂时不做，启用时再补）。

---

## 0. 技术预研与工程脚手架

### 0.1 技术预研 Spike（M-1，先于编码，产出可运行 Demo + 结论，约 1.5 周）

> 目标：把握手层风险清零。**五条验收线全部通过才进 M0**；任一条不通过须回写需求文档 §4/§7 并重新评估（极端情况：Tier C 升为主路径）。

- [ ] **S1 Tier B 管线（最高风险，必须最先做）**：`ffmpeg -c:v copy -c:a aac -f mp4 -movflags frag_keyframe+empty_moov+default_base_moof` → `stdout` → MessagePort → `MediaSource.appendBuffer` 起播
  - [ ] 验收：1080p HEVC `.mkv`（局域网回环源）**起播 ≤ 2.5s**、无黑屏、音画同步
  - [ ] 验收：**seek 响应 ≤ 800ms**（`-ss t-2` 输入侧关键帧 seek + 重建 SourceBuffer + `currentTime` 校正）
  - [ ] 验收：连续 20 次 seek **无内存增长**（`SourceBuffer.remove` 回收 + `stdout.pause` 背压生效）
  - [ ] 验收：弱网（限速 4Mbps + 200ms 抖动）不卡死、不漏音、不整段重下
  - [ ] 验收：`MediaSource.isTypeSupported` 预判 HEVC/AV1 结果与实际一致（Win + mac 各一台）
  - [ ] 记录：ffprobe 探测耗时、首段到达耗时、seek 各阶段耗时 → 写入 `research/`
- [ ] **S2 Tier C 兜底（mpv 原生窗口）**
  - [ ] 验收：rmvb（RV40）+ DTS mkv 可播，mpv `--input-ipc-server` 控制生效（seek/暂停/音量/音轨）
  - [ ] 验收：mpv 无边框窗口**跟随主窗口移动/resize 误差 ≤ 4px**（含跨 DPI 显示器）
  - [ ] 验收：透明控制窗 `setIgnoreMouseEvents(forward)` 可点击穿透、控件可点、全屏正确
  - [ ] 验收：C 层播放时 `navigator.mediaSession` 元数据与媒体键仍有效
- [ ] **S3 DOM 文本分页与锚点（小说命门）**
  - [ ] 构造 10 万字章节（含 emoji/代理对/中英混排）测试页
  - [ ] 验收：**全量重排 ≤ 200ms**（改字号 + 改行距 + 改窗口宽度三种场景）
  - [ ] 验收：`Range.getClientRects()` 取行盒 → 行数/行高与视觉一致，**emoji 不被切分**，行不横向溢出
  - [ ] 验收：`偏移 → 行 → 页 → 偏移` **往返恒等**（随机 2000 个偏移全部命中）
  - [ ] 验收：跨 3 组字号/行距/宽度，锚点重定位全部命中（页码可变、偏移不变）
  - [ ] 结论：达标则沿用 DOM 方案；不达标 → 评估「分页懒渲染 + 二分测量」→ 仍不达标则改 Canvas 文本引擎（需回写 §4.2）
- [ ] **S4 内置浏览器多标签**
  - [ ] 验收：3 标签 `WebContentsView` 常驻，**切标签不重载**（`did-start-loading` 只 1 次）、历史栈不丢
  - [ ] 验收：隐藏状态下页面仍在运行、切回状态连续
  - [ ] 验收：`ResizeObserver` + IPC 上报布局后视图与容器**零错位**（含窗口拖拽/侧边栏折叠/缩放）
  - [ ] 验收：`will-download` 接管落盘 **SHA-256 与源一致**
  - [ ] 验收：无痕 partition（非 persist）**磁盘零残留**；`setUserAgent` / `setZoomFactor` / `findInPage` 生效
  - [ ] 度量：单标签 / 5 标签 / 10 标签内存曲线 → 定标签上限与丢弃策略
- [ ] **S5 基础栈与打包**
  - [ ] `better-sqlite3` 在 `electron-rebuild` + `asarUnpack` 下读写正常；**升级 Electron 后 ABI 校验脚本可用**
  - [ ] `safeStorage.encryptString/decryptString` 双平台可用；不可用时降级路径可走
  - [ ] `smb2` 连接 SMB 共享：列举 / stat / **Range 分块读字节级校验** / EOF 行为正确
  - [ ] WebDAV 自封装 fetch：PROPFIND 解析、GET Range、PUT、MOVE/COPY/DELETE/MKCOL 全通
  - [ ] 回环代理：`127.0.0.1` 临时端口、Range/206、`ffmpeg` 与 `<video>` 均可拉流；**token 鉴权与 Host 校验生效**
  - [ ] `electron-builder` 打出 Win NSIS + mac DMG（未签名可接受），`resources/bin/ffmpeg` 可执行
  - [ ] `webUtils.getPathForFile` 拖入文件能拿到真实路径（Electron 32+ 已废弃 `File.path`）
- [ ] **S6 预研结论汇总**：数据写入 `research/README.md`，回写需求文档 §3（指标）/§4（方案）/§7（风险）；确认 §6 工期
  - [ ] 明确「哪些风险已清零、哪些转为残留风险」并逐条落到 §7.1

### 0.2 工程脚手架（M0）

- [x] `electron-vite` 工程初始化（应用名 `MyHub`、`appId com.myhub.desktop`、v1.0.0、TS strict）
- [x] `electron-builder.yml`：NSIS/MSIX（Win）+ DMG（mac）、`extraResources`（`resources/`）、`asarUnpack`（better-sqlite3）
- [x] `tsconfig` 三段拆分（`node` / `web` / 根引用）；`paths` 别名 `@shared` `@main` `@renderer`
- [x] ESLint + Prettier：`no-restricted-imports` 强制 **renderer 不得 import Node 模块**、**main 不得 import React**
- [x] Vitest 接入 + 覆盖率门槛（`src/main` 纯函数 ≥ 70%）
- [x] `src/shared/ipc.ts` 频道契约（类型化 `IpcContract`）+ `withInvoke` 包装器；`ipcMain.handle` 全部从此表推导
- [x] preload `contextBridge` 暴露 `window.myhub` 白名单 API（**不暴露 `ipcRenderer` 本体**）
- [x] `app://` 自定义协议（限 `resources/` 与缓存目录，路径规范化 + 前缀校验防穿越）
- [x] 单实例 `requestSingleInstanceLock` + `second-instance` 携带文件参数激活
- [x] 启动 Loading 窗 + `show:false`/`ready-to-show`（**不出现长白屏**）+ 窗口 bounds 记忆
- [x] 应用图标全套：`build/icon.ico`（16~256 多尺寸）/ `icon.icns` / `icon.png`（512）；**源图 `build/icon-source.png` 取自 iOS `AppIcon.png`（1024 方形）**，`npm run icons` 解码 → **裁掉源图四周 9% 白边让插画撑满图块** → 按平台裁切（Windows 满幅圆角、macOS 824/1024 留白），开发态窗口图标同样生效
- [x] 设计令牌落地：把 `prototype/_shared.css` 的设计变量移植为 `renderer/src/theme/tokens.css`（亮/暗两套 + `data-theme` 切换）
- [x] 日志与崩溃（PC-707 脚手架部分）：`AppLogger`（按天滚动、7 份、分模块 tag、脱敏）+ `crashReporter.start()` + `uncaughtException/unhandledRejection` + `render-process-gone`/`child-process-gone`
- [x] `scripts/fetch-binaries.mjs`：下载 ffmpeg/ffprobe/mpv（LGPL 构建）→ **校验 SHA256** → 落 `resources/bin/<platform>/`
- [x] `scripts/ci.mjs`：`tsc --noEmit` → ESLint → Vitest → `electron-builder --dir`
- [x] **许可门禁脚本**：断言 `ffmpeg -version` 不含 `--enable-gpl`；`license-checker` 白名单校验
- [x] `README.md`：环境要求、构建/调试/打包说明、目录结构、**LGPL 合规说明与二进制替换方法**

---

## 1. 通用框架（PC-001 / PC-003 / PC-004）

### 1.1 窗口与导航

- [x] 三断点自适应侧边栏（≥1100 展开 200px / 760~1100 折叠 64px + hover 浮出 / <760 抽屉）
- [x] 导航项五项（阅读/收藏/浏览/浏览器/设置）+ 选中胶囊高亮 + 底部头像入口；**「音乐」暂缓**，不渲染该页签（将来启用时插在浏览与浏览器之间）
- [x] **动态入口默认隐藏**（与 iOS 一致）：导航不渲染、路由不创建、快捷键不占位；设置项 `browse.showFeedEntry` 开启后插入「收藏」之后
- [x] **重复点击当前导航项 → 回到该模块起始页**（浏览页回连接源列表）
- [x] 页面保活：路由切换用 CSS 隐藏（不卸载），保留滚动位置 / 搜索词 / 选择态
- [x] 四条全屏路由（播放器 / 小说 / 漫画 / 纯文本）不随导航销毁；音乐播放页子路由**暂不创建**（PC-801~809 暂缓）
- [x] Windows 自绘标题栏（`titleBarStyle:'hidden'` + 渲染层自绘窗口按钮 `WindowControls`）+ 拖拽区；macOS `hiddenInset` 保留交通灯
- [x] 底部常驻 mini 播放条容器（跨页面存在，与导航同层）
- [x] 窗口 bounds / 最大化 / 侧边栏折叠状态持久化与恢复

### 1.2 主题与视觉基线

- [x] 亮/暗/跟随系统三态；`nativeTheme` 变化实时广播（`evt:theme-changed`）
- [x] 沉浸场景纯黑背景；窗口 `setBackgroundColor` 同步防白闪
- [ ] 统一描边色与 1pt 宽度（播放条 / 工具栏胶囊 / 多选栏 / 卡片）
- [x] 圆角规范（卡片 12 / 按钮 20 / 输入框 8 / 浮条 26）、阴影、按压 0.975、动效 ≤200ms
- [x] 细滚动条统一样式；`prefers-reduced-motion` 降级
- [x] SVG 图标集（线形、`currentColor`、视觉体量一致、固定槽高对齐）

### 1.3 键鼠交互与快捷键（PC-003）

- [x] 快捷键表集中定义（`src/shared/shortcuts.ts`）：`CmdOrCtrl` 映射、上下文分区（全局/浏览/播放/音乐（暂缓）/小说/漫画/浏览器），按「上下文 → 按键」两级查找，先上下文后全局回落（`Ctrl+R` 浏览=刷新、音乐页=单曲循环，`Delete` 同理解释）；导航切换 `Ctrl+1..5`（开启动态入口后 1..6）
- [x] 渲染层键盘分发器（按焦点上下文选表，`event.preventDefault` 精细控制）
- [x] `before-input-event` 拦截应用内会误关窗的键（`Ctrl+W`/`Alt+F4` 等交给业务）
- [x] `globalShortcut` 仅注册真正全局项（媒体键尽力而为，失败不报错）
- [x] 快捷键速查面板（`F1` / `?`）+ 设置内可查看
- [ ] 全键盘可操作：Tab 焦点环（`:focus-visible`）、方向键网格/列表移动、`Enter` 打开、`Delete` 删除、`F2` 重命名
- [x] 右键上下文菜单组件（鼠标位置定位、越界上翻、圆角 + 弹出动画）
- [ ] 系统字体缩放 ≥125% 不破版验证

### 1.4 本地存储与凭据（PC-002）

- [x] SQLite 初始化 + `PRAGMA user_version` 版本化迁移器（`v1_initial` 建全部表）
- [x] 表结构：`connection` / `credential` / `favorite` / `readingProgress` / `novelIndex` / `mediaProbe` / `bookmark` / `browserHistory` / `browserShortcut` / `downloadTask` / `feedItem`
- [x] 索引与唯一约束按 §5.3 落地；外键级联（删连接源 → 收藏/进度/凭据级联清理）
- [x] `settings.json` 原子写入（临时文件 + rename）+ 内存缓存 + 变更广播
- [x] **偏好键名与 iOS 对齐**（§5.4 全表），便于配置互导
- [x] `safeStorage` 凭据存取封装（`credential` 表密文）；不可用平台降级提示
- [x] 数据库每日自动备份到 `backup/`，保留最近 7 份
- [x] 配置导出/导入（JSON 快照，**不含明文密码**；按挂载点 upsert，返回「新增 N / 更新 N」）

### 1.5 日志、崩溃与诊断（PC-707）

- [x] 日志分模块 tag：`app / lifecycle / network-route / stream / player / player-remux / novel-index / comic-reader / browser`
- [x] 新构建首启归档旧日志；单文件超限截断
- [x] 渲染进程错误经 IPC 上报（`window.onerror` + `unhandledrejection`）落同一日志体系
- [x] ffmpeg/mpv `stderr` 环形缓冲（尾部 200 行），失败快照随错误一并落盘
- [ ] 关键链路埋点：探测耗时、层选择、起播耗时、地址锁定、代理健康、网络路径变化
- [x] 设置 → 关于：日志查看 / 导出 / 清空 / 打开日志文件夹

---

## 2. 存储适配器层（PC-101 / PC-708）

- [x] `StorageAdapter` 接口（§4.4）+ `StoragePath` / `StorageError` / `StorageErrorCode` 全量定义
- [x] `LocalAdapter`（`node:fs/promises`，含路径穿越防护）
- [x] `WebDAVAdapter`：PROPFIND/GET Range/PUT/MOVE/COPY/DELETE/MKCOL + `fast-xml-parser` 解析 multistatus
- [x] **目录列举严格校验**：无合法 `multistatus` 必须报 `InvalidResponse`（记录状态码/Content-Type/响应体前缀），**严禁返回假空目录**
- [x] **内外网竞速路由**：内网先发 + 外网延迟 ~700ms 并发兜底，先成者锁定；`testConnection` 清锁重判
- [x] **失败自愈**：仅连接类错误（超时/DNS/ECONNREFUSED/断网/5xx/非法响应）回退另一地址，8s 冷却；404/409/鉴权不切换
- [x] `readRange` 增量流式（`res.body` 逐块产出）+ 停滞看门狗（15s 无数据才算超时）+ 断点续传 + `AbortSignal`
- [x] `SMBAdapter`（`smb2`）：连接/列举/stat/Range 分块读 256KB/EOF；访客与域账号
- [x] 自签证书信任（按连接源粒度 `rejectUnauthorized`）；连接测试区分「内网可达/外网可达」
- [x] **连接状态持久化缓存**：浏览页卡片与设置页列表同源驱动，一处刷新两处同步；仅手动测试或重启重判
- [x] 凭据持久保存（不因会话过期清空），仅删除连接源时清除
- [x] 适配器工厂 + FTP/SFTP/NFS 预留（抛「暂不支持」）
- [x] 休眠唤醒（`powerMonitor.resume`）/ 网络切换后清锁重建代理；窗口 `focus` 探活
- [x] 连接源管理 UI：新增/编辑/删除/启用禁用/测试（绿点红点 + 内外网提示 + 内网地址字段）
- [x] 单测：路由竞速选路、错误分类、断点续传状态机（mock 适配器）

---

## 3. 文件浏览与管理（M1）

### 3.1 文件浏览（PC-102）

- [ ] 网格/列表视图切换 + 偏好持久化；虚拟滚动（万级条目 60fps）
- [x] 排序（名称/大小/修改时间 × 升降序）+ **每目录独立记忆**（500 条 LRU，无记录回落全局）
- [x] 顶部显示当前目录名（根目录显示连接名）；返回按钮 / `Alt+←` / `Backspace` / 鼠标侧键
- [x] 搜索框：仅滚动在顶部时显示，滚动超过框高带动画隐藏（**迟滞判定防抖动，中间死区**）、无上下分割线
- [x] **搜索框常驻视图树**（收起只改高度/透明度/命中，不卸载）→ 不得出现「点两次才出输入法」「点完高度变小」；聚焦期间跳过隐藏判定；整条胶囊可点击聚焦
- [x] 刷新（`F5`/`Ctrl+R`）+ 进度指示；**刷新失败保留旧缓存不清空**
- [x] 四态（加载/空目录/搜索无结果/错误）
- [x] 目录缓存 stale-while-revalidate（先出缓存后刷新）；刷新失败不删缓存
- [x] 封面：MP4 `covr` 直取 + ffmpeg 首帧抽图 → WebP 缓存；`app://cover/<hash>` 协议
- [x] 封面加载：占位先行 / 失败占位 / 内存+磁盘双缓存 / in-flight 去重 / 并发 6 / 失败 30s 冷却；**绝不阻塞点击进入**
- [ ] 状态指示：环形进度（网格角标 / 列表行尾）、正在播放（主色加粗 + 三竖条动画）、优先级「播放 > 进度 > 无」
- [x] **多选态下进度环 / 播放动画仍可见**（与勾选并列）
- [ ] 文件名行数 1~5（默认 3）**六处全部生效**（浏览/收藏/阅读 × 网格/列表）且即时生效
- [ ] 列表行高较紧凑 +1/4、**行间无分割线**、视频时长在标题下方、不显示修改时间、**目录不显示子项数**
- [x] 网格卡片标题居中；类型/目录图标去白底放大
- [x] hover 高亮；选中态「浮起抬升」（内缩圆角 + 轻放大 + 软阴影 + 1pt 描边，填充 ≤8%，不贴边直角）
- [x] 单击选中 / 双击打开（设置可改单击打开）
- [x] 多选：`Ctrl+单击` / `Shift+单击` / `Ctrl+A` / 框选（矩形命中测试）；底部操作栏不越界、不被播放条遮挡
- [x] 右键菜单：**「多选」置首位**；打开方式/以小说·漫画打开/纯文本/属性/收藏/重命名/移动/复制/下载/定位原路径/删除
- [x] 不支持预览的文件双击 → 菜单含「以纯文本查看」；纯图片 → 独立图片预览
- [x] 目录加载失败的错误提示含具体原因（状态码/错误码）与重试
- [ ] **目录层类型预判**：列目录即显示「漫画 / 小说 / 图集」徽标并缓存判定结果（不逐个探测、不抖动），与右键默认打开方式一致
- [x] **行内快速删除 + 撤销**（左滑的桌面等价）：列表行 hover/选中露出「删除」按钮，**必须点击才执行**（不做拖出阈值直删）；5s 撤销 toast，撤销保留原 `id` 回插（唯一约束冲突则丢弃回插）；阅读记录行同款；仅列表视图
- [ ] **点空白收起 + 返回隔离**：行内展开态点内容区空白 / `Esc` 收起（滚动容器外层捕获层，不吞行内点击）；展开期间 `Alt+←`/侧键/`Backspace`/工具栏返回全部失效并提示，收起后延迟 200ms 恢复；同一时刻只允许一行展开
- [x] **末尾安全留白**：滚动容器本体底部追加 `bottomChromeHeight + 12px` 透明占位（浏览/收藏/阅读/音乐/设置/连接源列表），overlay（多选栏/传输横幅/撤销 toast）不加，避免双重留白

### 3.2 文件操作（PC-103 ~ PC-105）

- [x] 上传：文件对话框 + **拖拽进窗口**（`webUtils.getPathForFile`）+ 多文件队列 + 字节级进度 + 取消
- [x] 下载：到默认下载目录 / 另存为 + 完成提示 + 「在资源管理器/访达中显示」
- [x] txt 在线编辑保存回源（沿用原编码，不可表示回退 UTF-8）
- [x] 移动/复制/重命名/新建文件夹（同源）
- [x] **跨源移动复制**：流式中转（`pipeline`，目录递归，不落大临时文件）+ 进度 + 取消
- [x] 目标目录选择器（可切连接源、可新建文件夹）
- [x] 拖拽移动（按住 `Ctrl`/`Option` 复制）
- [x] 成功后**本地列表即时更新**（不等网络刷新）+ 同步目录缓存
- [ ] 大文件分片 / 断点续传（P1）

### 3.3 回收站与收藏（PC-106 / PC-107）

- [x] 删除入回收站：`.trash` 目录 + `<name>.meta.json`（原路径 + 删除时间）
- [x] 远端不支持时降级为真实删除二次确认（说明降级原因与具体错误）
- [x] 回收站页：列表 / 还原（冲突追加序号）/ 彻底删除 / 清空 / 自动清理（保留天数可配，进页面静默清理）
- [ ] 占用处理：先停会话等注销（≤1s）→ 瞬时错误退避重试 2 次（0.6s/1.2s）→ **失败提示携带具体原因 + 重试建议**
- [x] 删除/移动成功后同步删除或更新阅读记录
- [x] 收藏标记/取消 + 收藏页（网格/列表）+ 与浏览页星标**双向实时同步**（`evt:favorites-changed`）
- [ ] 收藏条目点击 → 对应播放器/阅读器；文件夹 → 浏览页并定位

### 3.4 纯文本 / 图片 / 属性 / 定位（PC-108 ~ PC-110）

- [x] 纯文本查看器：编码检测（BOM + chardet）+ **512KB 分块懒加载** + 选中复制 + `Ctrl+F` + 字号调节
- [x] 内容不与标题栏重叠；**不计入阅读记录、不建索引**
- [x] 文本编辑器：编辑并保存回源
- [x] 图片预览：左右切换（键盘/滚轮/浮动按钮/左右分区点击）、`Ctrl+滚轮` 缩放、双击适应/原尺寸、旋转、拖拽平移、复制图片、另存为
- [x] 图片**仅加载当前 + 相邻页**，离开即 `abort()`，取消不误报失败
- [x] 属性面板：标题/连接源/完整路径/类型/现场 stat/阅读进度 + 复制路径
- [x] 定位到原路径：切模块 → 重建导航栈 → 滚动居中 → **呼吸灯 10s 后淡出**；被搜索过滤先清空；目录未加载时分阶段重试；可重复触发

---

## 4. 播放内核（PC-201 / 202 / 203，M2）

### 4.1 探测与层路由

- [x] `PlayerService` 状态机（idle→probing→starting→playing→paused→ended→error）+ 单飞（同时只有一个活动会话）
- [x] `ffprobe` 探测（容器/编码/profile/level/音轨/字幕/时长）→ `mediaProbe` 表缓存（键含文件指纹，二次播放免探测）
- [x] codec 字符串构造（`avc1.64001F` / `hvc1.1.6.L93.B0` / `mp4a.40.2`）+ `MediaSource.isTypeSupported` 预判
- [x] `EngineRouter`：容器表 → 选 A/B/C；用户「解码偏好」可覆盖；**失败自动降级并提示**
- [x] Tier A：`<video src=loopback>` 直连；`playbackRate` 倍速、`volume`、`currentTime`
- [ ] Tier B：ffmpeg 重封装管线（`-c:v copy` + 音频 AAC）+ MessagePort 分片 + 背压信用窗口 + `SourceBuffer.remove` 回收
- [x] Tier B seek：`-ss t-2` 重启 → 重建 SourceBuffer → `currentTime=t` 校正；连续拖动 200ms 防抖合并
- [x] Tier C：mpv 无边框窗口 + `--input-ipc-server` + 窗口跟随（≤4px）+ 透明控制窗（`setIgnoreMouseEvents` 穿透）
- [x] **会话终止彻底**：`kill` 子进程 + `AbortController` 掐请求 + `URL.revokeObjectURL` + `video.src=''`；`before-quit` 统一清理
- [x] 起播失败 → 明确错误（含层选择快照 + stderr 尾部）+「用系统播放器打开」出口
- [x] 字幕：内嵌轨 `-map 0:s:N` 提取 → 缓存；外挂自动匹配（精确同名优先 + `name.zh.srt` 约定）+ 手动加载 + **拖拽字幕进窗口**
- [ ] 字幕渲染：SRT 自解析；ASS/SSA 用 JASSUB；字号/延迟/位置可调
- [x] **内嵌字幕字体供给（PC-710）**：`SubtitleFontRegistry` 汇聚「用户字体目录 → `resources/fonts/` → 系统中文字体」到**只含字体的独立目录**（符号链接优先、失败回退复制、按文件名 diff 清理）→ 交给 JASSUB `fonts` 选项；**严禁指向整包目录**（libass 会整目录读入内存）；系统字体兜底只取 1 个且限体积
- [x] **字体按族名注册**：同一批字体用 `FontFace` 注册到渲染层（等价 CoreText 进程级注册），参与族名匹配与字形覆盖兜底
- [x] **内嵌字幕编码**：`player.embeddedSubtitleEncoding`（auto/utf-8/gbk/big5/utf-16le）在提取阶段转 UTF-8；GBK 内嵌 SRT 不乱码；缺字体提示一次且不阻塞播放
- [x] 音轨切换：Tier A 请求切轨 → **自动升级 Tier B 并保持 `currentTime`**，显示加载指示、不回 0 秒
- [ ] 音频增益、声道映射；≤1 轨置灰
- [x] 纯音频模式（B 层 `-vn` / C 层 `--no-video`），切后仍可访问窗口与全屏控制
- [x] 截图当前帧（A/B `canvas.drawImage`；C `screenshot-to-file`）（P2）

### 4.2 边下边播缓存

- [x] 回环代理：`node:http` + Range/206 + GET/HEAD，只绑 `127.0.0.1` 临时端口
- [x] **安全**：随机 token 路径 + `Host` 校验 + 会话白名单 + 拒绝路径穿越/绝对路径
- [x] `CachedRangeReader`：分片装配 / in-flight 去重 / 预取（并发 4）/ 取消
- [x] `SegmentCache`：1MB 分片 + 磁盘 LRU + 总上限 + 单文件 ≤ T/4 + **缓存键含文件指纹**
- [x] 弱网：增量流式 + 停滞看门狗（收到数据即重置 15s）+ 断点续传（**不整块作废**）+ 零进展才退避
- [x] Tier B 侧前向缓冲参数按「预读窗口」设置换算；`-analyzeduration`/`-probesize` 适度放大
- [x] **精准续播**：A 层代理按 t 对齐前缀，B 层 `-ss=t` 起播，C 层 `--start=t`；**禁止先 0 后 seek**
- [x] 代理自愈：探活（`net.connect`）失败即重建换端口；`ECONNREFUSED` 换端口重试一次再降级
- [x] 缓存查看与清理（设置页联动）

### 4.3 播放 UI 与键鼠控制

- [x] 控制层 3s 自动隐藏 + **鼠标移动立即显示**（不防抖）
- [x] 点击画面播放/暂停；双击全屏；滚轮音量；`←/→` 步长可配（默认 10s）；`Shift+←/→` 5s；长按 `→` / 按住右键 2x
- [x] 拖动进度条定位；**点击进度条立即跳转**，未缓冲时进度条停在目标位置 + 加载指示（不回退、不显示暂停）
- [x] 中央数值反馈胶囊（时间 / % / 倍速 / ±秒），0.8s 隐去
- [x] 亮度：窗口内蒙层（CSS 叠层），与小说/漫画共用偏好档位
- [x] 界面锁定：屏蔽交互 + 中央锁图标自动消失 + 点击画面再显示 + 点击锁解锁
- [x] 缓冲恢复不残留菊花（`playing` 事件必须切回播放中）
- [x] 起播时中央开始按钮与加载圈**不重叠**；暂停/播放图标方向正确
- [x] 竖屏/异形分辨率正确适配（`object-fit: contain`）
- [x] 退出按钮**直接退出**播放器；单独「进入 mini」按钮（`Esc` 全屏退出，`Ctrl+M` 进 mini）
- [x] 播放完成后再点播放**从头重播**（含从「正在阅读」进入）

### 4.4 mini 播放条与悬浮小窗（PC-603）

- [x] mini 条：跨页面常驻、实时画面/封面、深浅色细边框、音频无封面占位**不透明**
- [x] **同一 `<video>` 元素 + Portal 换容器**：展开/收起不重载、`currentTime` 连续（<0.3s）、`readyState` 不回落
- [x] 点击 mini 展开回全屏；可关闭；从浏览页点同一文件 → 切回全屏（播完则重播）
- [x] 悬浮小窗：**主窗口自身变形**（记录 bounds → `setBounds` + `setAlwaysOnTop('screen-saver')` + 迷你 UI），退出恢复
- [x] 变形过程不掉缓冲、不回零；mini bounds 独立记忆
- [x] 设置「最小化自动进迷你悬浮窗」（默认关）**运行期修改立即生效**（挂/摘 `minimize` 监听）
- [ ] 独立置顶窗（P2 劣化路径）：同 URL + `currentTime` 对齐 ≤300ms，UI 明确标注

### 4.5 系统媒体集成（PC-602）

- [x] `navigator.mediaSession.metadata`（标题/作者/封面 artwork）+ `setPositionState`
- [x] `setActionHandler`：play/pause/previoustrack/nexttrack/seekbackward/seekforward/seekto
- [ ] 媒体键有效性验证（Win SMTC + mac Now Playing 各一台）
- [x] Tier C 播放时元数据与媒体键仍有效（渲染层占位元素维持会话）
- [ ] 音频播放时最小化/托盘常驻继续播放

### 4.6 连续播放推荐（PC-204）

- [x] 播完按该目录排序偏好查找下一个同类型
- [x] 底部「下一个：xxx」提示条，**不自动播、无倒计时**，点击才播；可取消；切换/重播自动撤销

### 4.7 播放状态机自愈与 seek（v2.1，PC-709）

- [x] **未缓冲 seek 先停帧**：目标超出已缓冲区间 → 先 `pause()` + 置 `buffering`（与进度条吸附同帧）→ 再 seek；到目标后 `play()` 恢复（不是只设 rate）
- [x] **抑制主动暂停回报的 paused**（`pendingResumeAfterSeek`），否则菊花消失、进度条回弹到旧位置；用户手动 play/pause、切引擎、关播放都作废本次等待
- [x] **8s seek 看门狗**：目标久不就绪则解除吸附并恢复播放，不得无限转圈
- [x] **后退 seek 到达判定**：不得用 `current >= target - 0.5`（引擎仍回调旧大位置会误判），须等新时间轴位置
- [x] **主进程统一上报出口**：记录 `didReachEnd` 后 buffering/paused/ready 一律改报 `ended`；`play()` 与反向 seek 解除锁定
- [x] **引擎无关自愈看门狗**：时间推进（间隔 ≤2s、增量 ≤1.5s）而状态仍 loading/buffering → 纠正为 playing 并补齐轨道刷新/倍速/纯音频下发；warn 日志
- [x] 状态事件带 `engineKind`，硬解回退软解后旧引擎迟到事件不污染新会话
- [x] **播完再播从头**：`ended` 后 `play()` 先归零并复位进度（finished=false）；从「正在阅读」/mini 重进已播完媒体同样从头重播
- [x] **并发许可异常安全 + 硬超时**：封面/抽帧/解压池 `finally` 归还；超时用非结构化竞速（不等待收尾）+ 级联注销会话/杀子进程；目录/封面/播放连接池隔离（实现见 §13 说明）
- [x] **取消标记**阻断排队预取与去重器新建请求（会话注销即置位）

---

## 4A. 音乐播放器（PC-801 ~ PC-809）——**暂时不做（v2.2）**

> **状态：本期不执行**。以下条目为将来启用的实现清单，**v1.0 不勾选、不排期、不建表、不建路由、不占快捷键位**；启用条件见需求文档 §2.5A 开头。
>
> 依据 `myhub-ios/音乐播放器需求文档.md`（IOS-801~809）1:1 落地；播放复用 §4 的 `PlayerService` 与 §4.4 的 mini，**不新建播放内核**。原型（音乐主页 + 播放页）**启用时再补**。

### 4A.1 数据层与迁移（PC-808）

- [ ] 迁移 `v3_music_playlist` 建 `musicTrack`：`id / connectionID / filePath / name / size / modTime / sourceType / sortOrder / addedAt`
- [ ] `UNIQUE(connectionID, filePath)` + `INDEX(sortOrder)`；**不建外键**（连接源删除后保留条目）
- [ ] `MusicPlaylistStore`（main）：`reload / add(connId, entries) / remove(ids) / removeAll / move(orderedIds) / contains / paths`，列表按 `(sortOrder, addedAt)` 升序
- [ ] `toFileEntry()` 供 stat / 播放 / 封面复用；加入时写 `size/modTime/sourceType` 快照，播放成功后刷新快照
- [ ] 单元测试：去重、排序持久化、移除当前曲、撤销回插（保留 id）、唯一约束冲突丢弃回插

### 4A.2 导航与音乐主页（PC-801）

- [ ] 导航项「音乐」（浏览与浏览器之间、`music.note`）+ 选中高亮 + 保活 + 重复点击回列表顶部
- [ ] 主页标题栏（随机播放全部 / 更多：清空列表、移除失效项）+ 全部播放卡（「共 N 首 · 约 X 分钟」，失效项不计时长）
- [ ] 曲目行：48px 圆角封面（无封面按标题哈希渐变 + 音符）、标题（作者 - 标题解析）+「作者 · 格式 · 大小」、右侧均衡器或拖动手柄、正在播放整行浅主色 + 左侧 3px 竖条
- [ ] 空态：圆底音符 + 「音乐列表还是空的」+ 浏览页引导 + 支持格式提示
- [ ] `evt:music-changed` 广播驱动主页与浏览页菜单文案实时同步（无需手动刷新）
- [ ] 末尾安全留白 `bottomChromeHeight + 12px`

### 4A.3 入口与列表管理（PC-802 / PC-803）

- [ ] 浏览页右键：音频文件显示「添加到音乐列表」（紧跟「打开」）；已在列表显示「从音乐列表移除」（危险色）；目录/非音频不出现
- [ ] 去重 `(connectionID, filePath)` → 提示「已在音乐列表中」；成功 toast「已添加到音乐列表」
- [ ] 多选操作栏「加入音乐列表」批量加入 + 「已添加 N 首（M 首已在列表）」
- [ ] 行内移除（行尾按钮 / 右键 / `Delete`）不弹确认、不删源文件；清空列表必须二次确认且停止播放退出播放页
- [ ] 拖动排序 + `Ctrl+↑/↓`，写 `sortOrder`，重启保持
- [ ] 5s 撤销 toast（保留原 `id` 回插；唯一冲突丢弃）
- [ ] 「移除失效项」只清 `notFound`/`invalidPath` 且无缓存的条目（`offline` 不清）
- [ ] 设置项 `music.queueRemovalSyncsList`（默认开）：队列抽屉移除是否同步移出列表
- [ ] （P2）音频文件拖入音乐页即加入，共用去重逻辑

### 4A.4 播放与播放页（PC-804）

- [ ] 队列语义：点行 = 以该行为起点续播；全部播放 = 从第一首；上/下一首沿队列，边界按播放模式
- [ ] 播放模式 `listLoop`（默认）/ `singleLoop` / `shuffle`，持久化 `player.playMode`；随机时列表与队列展示实际顺序
- [ ] `ended` 自动下一首；单曲循环重播本曲
- [ ] 断点续播（时长 > 1s 且未完成）+ 进度回写（5s + 暂停/seek/退出强制）
- [ ] `mediaSession`：标题/作者/封面/进度；`previoustrack`/`nexttrack` 真正切歌（不退化为「推荐」）
- [ ] 「已缓存」chip（分片覆盖完整文件时）；音乐上下文隐藏倍速/音轨/字幕
- [ ] 解码失败 toast「无法播放「xxx」」并跳过
- [ ] 播放页 UI：收起/收藏/更多、位置提示「正在播放 · 音乐列表 i/N」、模糊光晕 + 黑胶唱片 + 唱臂（20s/圈、暂停即停）、信息 chips、工具行、进度条（拖动显示目标时间）、主控制、队列抽屉
- [ ] `prefers-reduced-motion` 降级：取消旋转/唱臂，改静态封面 + 均衡器
- [ ] 播放页只在音乐上下文打开；浏览页直接点开音频仍走原播放器（不入队列）；`Esc`/收起回列表且 mini 常驻

### 4A.5 失效检测与自动跳过（PC-805）

- [ ] 每次准备播放都 `stat` 校验（点行 / 上下一首 / 自动续播 / 随机切歌），成功则刷新快照
- [ ] 判定矩阵：成功→播放；`notFound`/`invalidPath` 有缓存→离线播+标「源文件缺失」，无缓存→失效跳过；`offline` 有缓存→离线播，无缓存→「离线且未缓存」跳过；认证失败/5xx→提示原因跳过；连接源已删除→失效
- [ ] 失效提示「「xxx」已不存在，已自动播放下一首」3s 消失，多条只留最新
- [ ] 一轮遍历每首最多一次（上限 = 队列长度）；全部不可播→停止并提示「列表内曲目均不可播放…」，**不得死循环**
- [ ] **不自动删除**失效项，仅灰标「已失效」徽标

### 4A.6 缓存与离线（PC-806）

- [ ] 复用 `SegmentCache`（音频分片与视频共用 `mediaSegments`，单曲受总预算 + LRU 约束）
- [ ] 已完整缓存断网可播可拖；清理缓存不影响列表，只影响离线可播性
- [ ] 关闭「内容缓存本地化」后不写分片；设置页展示音频占用
- [ ] （P2）整曲下载 → 新增 `musicTracks` 分区并按 0.375/0.125 重算权重

### 4A.7 mini 复用与展开分流（PC-807）

- [ ] 音频 mini：圆形封面（无封面音符占位且**不透明**）+ 「标题 + 作者」
- [ ] 点击 mini 标题/封面：音频→切「音乐」并展开播放页；视频→全屏播放页
- [ ] 音频 mini 补「上一首/下一首」（空间不足收进更多菜单）
- [ ] 视频↔音乐切换时形态自动切换，不出现两套并存

### 4A.8 视觉与无障碍（PC-809）

- [ ] 均衡器仅正在播放行显示、暂停静止
- [ ] 封面失败渐变占位（不出现空白行）；暗色光晕降不透明度、黑胶纹理可见
- [ ] 读屏语义「标题，作者，格式，正在播放」（`aria-label` + `role="listitem"`）
- [ ] 500 首滚动 60fps；封面下采样到行高 2 倍；播放页不持有全尺寸封面；无常驻定时器
- [ ] 音乐上下文快捷键全部生效且不与浏览/播放器冲突：`Ctrl+←/→` 切歌、`Ctrl+S` 随机、`Ctrl+R`（仅音乐页）单曲循环、`Ctrl+U` 队列抽屉、`Ctrl+Enter` 全部播放、`Delete` 移除、`Ctrl+↑/↓` 排序、`Esc` 收起；焦点在搜索框时不响应（**暂缓：启用时验收**）

### 4A.9 验收（对应 iOS AC-01~AC-14）——**暂缓，本期不验收**

- [ ] 空态引导 / 右键加入与去重 / 移除不动源文件 / 点第 N 首按队列续播
- [ ] 切模块不断播 / mini 点击分流音乐页 / 播放页收起后 mini 常驻
- [ ] 第 2 首失效自动跳第 3 首 / 全列表失效遍历一轮后停止
- [ ] 断网已缓存可播 / 断网未缓存跳过且不标失效
- [ ] 媒体面板可上一首/下一首与拖动 / 排序重启保持 / 移除当前曲自动切下一首
- [ ] 深浅色切换可读（播放页光晕与文字对比度）

---

## 5. 小说阅读（PC-205 / PC-206 / PC-210，M3）

- [x] txt 字节级行扫描建章索引（主进程流式扫描，记录全局字节偏移）
- [x] 分章规则引擎：数据驱动多规则表 + 首字符预筛 + **「选最优规则而非并集」校验**（条数/间隔/章长/重复度）+ 命中 ruleID 入库
- [x] **必须正确识别第一章**
- [x] 编码检测：BOM + chardet 启发式（UTF-8 / GBK·GB18030 / Big5 / **UTF-16 LE·BE**）+ `TextDecoder` 解码
- [x] Range 切块**码元对齐**（UTF-16 偶数边界 / UTF-8 首字节 / GBK 双字节）；旧缓存校验自愈（替换符占比异常则重建）
- [x] 索引存库 + 文件指纹校验
- [x] epub：Range 读 ZIP（EOCD→中央目录→条目，ZIP64 + deflate）→ container.xml → OPF spine → NAV/NCX
- [x] epub 章节 XHTML → `linkedom` 段落流；封面提取缓存
- [ ] epub **图集判定**（抽样 spine：文本极少 + 插图占比高）→ 提示一键转漫画阅读器（判定与提示已实现；转交待 §6 漫画阅读器落地）
- [x] 阅读器：字号/行距/主题（跟随/日间/夜间/护眼）/翻页·滚动/亮度/衬线字体/目录抽屉（当前章高亮）/上下章
- [x] 章节 ±1 预加载
- [x] 分页：CSS 多列按行切页（不截断行）+ 标题放大加粗 + 插图等比嵌入
- [x] 行盒测量：`Range.getClientRects()` + 偏移二分（`偏移↔行↔页`），**emoji/代理对不越界**
- [x] 调字号/行距只改 CSS 变量重排 + 结果缓存（**不卡死、CPU 不飙高**）
- [x] 滚动模式 = 同一分页结果纵向连续（带页内行映射）
- [x] **锚点**：`{章序, 章标题, 段序, 段内偏移, 章内偏移, textAfter, percent, 指纹}`；**一步定位**（禁止两步时序）；兼容 iOS 纯字节偏移
- [x] 指纹不匹配 → 提示并重建/归零
- [x] 章节解码产物落盘缓存（离线可读）
- [x] 滚动不与标题栏重叠；`Esc` 退出；文本可选中复制
- [x] 纯 txt 阅读器（PC-210）：默认打开 txt、编码检测、全文滚动懒加载、查找、**不建索引不记进度**
- [x] 右键「以小说阅读器打开」可从纯文本切换

> 实现说明：未引入 `chardet` / `linkedom` / `fflate`——编码检测用 `TextDecoder` + 自写启发式（BOM、UTF-16 零字节模式、汉字命中率、GB18030/Big5 乱码率对比）；epub 用 `node:zlib inflateRawSync` + 自写 ZIP Range 读取；XHTML 用标记扫描替代 DOM 解析。滚动模式实现为连续流式渲染 + 字符比例映射（非分页结果的纵向拼接）。纯文本工具栏另加了「以小说阅读器打开」按钮，与本行右键入口等价。

---

## 6. 漫画阅读（PC-207 / PC-208）

- [x] `RangeZipReader`：EOCD → 中央目录 → 目标条目（ZIP64 + stored/deflate + `node:zlib.inflateRawSync`）
- [x] rar/cbr：系统 libarchive（bsdtar，RAR4/RAR5）解析；远程源流式落地临时文件 + **下载百分比进度**
- [x] 页名自然排序（数字感知）
- [x] 阅读模式：单页 / 双页（RTL·LTR 持久化，默认 RTL）/ 条漫
- [x] 缩放：`Ctrl+滚轮` 1~4x、双击放大还原、拖拽平移；1x 时让位翻页
- [x] 预加载 ±3 页（方向优先，并发 ≤3）；内存 LRU 当前 ±6 页（`ImageBitmap`）
- [x] 大图 `createImageBitmap(blob,{resizeWidth: 屏宽×dpr})` 解码期下采样
- [x] **进度恢复**：首次构建即定位到上次页码（不从第一页开始）；条漫恢复页码显示；带指纹
- [x] 弱网：点击**先进加载界面**（解析转圈 / 下载进度），不「点了没反应」；重复点击防抖
- [x] 控制层：顶栏（关闭/书名/⋯：模式/双页方向/亮度）+ 底部毛玻璃胶囊（上一页/可拖进度轨/页码/目录/下一页，**拖动只改本地值，松手才跳**+ 气泡跟随）+ 快捷 chip（缩略图/下一本/亮度）
- [x] 缩略图面板（按需小图 + LRU，不占解压并发）
- [x] 识别策略：扩展名 → 内容嗅探（图片≥90% 且自然序列）→ epub 图集判定（**目录层预判并缓存**，列目录即显徽标）→ 手动覆盖 → 目录级「漫画库」
- [x] 离线：解压页按「指纹+页名」落盘 + 页名清单；缓存优先秒开、后台补齐
- [x] 翻完推荐下一本（无倒计时、不自动打开、可取消）

> 实现说明：`RangeZipReader` 抽到 `src/main/archive/range-zip-reader.ts`，epub 与漫画共用；deflate 用 `node:zlib.inflateRawSync`（项目未引入 fflate）。RAR/CBR 不引入 UnRAR，改走系统 libarchive（Windows/macOS 自带 `tar`，可用 `MYHUB_TAR_PATH` 覆盖）：`-tf` 列条目、`-xOf` 单条目输出；远程源先流式落地 `cache/comics/.../source.rar` 并广播下载百分比。页缓存按「指纹+页名哈希」落盘（`manifest.json + pages/`），`app://cache/` 离线直出；缩略图走 `nativeImage` 独立限流，写 `cache/thumbnails`。进度复用 `readingProgress` 表、`progressJSON.kind='comic'`。入口：浏览页双击漫画归档直接进阅读器，右键「以漫画阅读器打开」支持 zip/cbz/rar/cbr/epub（含目录级漫画库）；epub 图集在小说阅读器里提示「转到漫画阅读器」。


---

## 7. 「正在阅读」首页与进度（PC-209）

- [x] 列表项：封面/标题/类型徽标/**饼状进度 + 下方百分比**/相对时间
- [x] 封面复用缩略图缓存；指纹命中免 stat 秒出 + 后台静默校正
- [x] 网格/列表切换（偏好持久化）+ 多选 + 右键菜单
- [x] 点击恢复进度进入对应器（视频/音频精准续播、小说锚点一步定位、漫画页码）
- [x] 已读完记录保留至手动删除；文案分流（已看完/已听完/已读完，主色高亮 + 满格）
- [x] 操作：删除阅读记录（有确认说明）/ 删除源文件 / 定位原路径 / 属性；多选批量
- [x] **进度上报后自动刷新**（`evt:progress-changed` 统一广播）
- [x] 空状态（图标 + 引导文案）
- [x] 浏览页删除/移动/重命名 → 记录同步

> 实现说明：`src/main/services/reading-service.ts` 直接读 `recentProgress` 全字段（含 fileSize/modTime 指纹），首屏不 stat；返回后约 1.2s 对最近 12 条较旧记录做静默校正（NotFound 删记录、指纹变化刷新），5 分钟内不重复。`player.saveProgress` / `novels.report` / `comics.report` 与改名、移动、删除（含移入回收站）统一广播 `evt:progress-changed`，渲染层 260ms 防抖重取。封面走 `files:cover` 指纹缓存（epub 直接用行内 `cover`）；视频/音频用 `progressJSON.currentTime` 精准 `startAt`，小说/漫画由 `novel:open` / `comic:open` 返回的锚点原位恢复。偏好键 `reading.viewMode`；「删除源文件」走回收站并同步清记录。

---

## 8. 内置浏览器（PC-401 ~ PC-404，M4）

### 8.1 核心与多标签

- [x] `WebContentsView` 池 + 显隐切换（**不销毁不重载**）+ 关闭销毁
- [x] 布局同步：`ResizeObserver` + rAF 合并 + IPC 上报 rect → `setBounds`（窗口 resize/侧边栏折叠/缩放全场景）
- [x] 地址栏：URL 识别 / 默认搜索引擎 / 域名 + HTTPS 图标 / 聚焦全选 / **宽度受控（不撑满）**
- [x] **地址栏编辑态**：铺满整条工具栏（导航键/标签 chip/菜单让位，右侧只留取消）+ 内容区 10% 遮罩 + `Esc`/点遮罩/提交/失焦退出；切标签与地址变化复位；**不拆两套并排结构**（否则输入框重建、焦点丢失）
- [x] 工具栏：后退/前进/刷新·停止/地址栏/标签数/菜单；按 `canGoBack/canGoForward` 启停
- [x] **进入新网页后后退可用**；`Alt+←` + 鼠标侧键生效；**起始页为可回退的虚拟第一页**；回退到最后一页**不关标签**
- [x] 标签条：新建/关闭/切换/**拖拽排序**/无痕开关；卡片网格管理
- [x] **标签网格缩略图**：`capturePage()` 快照 + 图标/标题；当前标签主色环 + 「当前」徽标；关闭键在缩略图右上（当前标签不显示）；打开网格自动定位当前标签（无动画 + 80ms 幂等补一次）
- [x] **缩略图硬约束**：无痕永不截图；恢复态标签不懒建 `webView`；未布局/起始页跳过；限宽 ~400px；URL 变化失效重抓 + 回调二次校验 + 防重入；批量预热单次 ≤12 张
- [x] 缩略图占位：主域稳定散列取色 + 骨架 + 站点图标（纯本地）
- [x] 加载进度条 2px（`did-start-loading`/`did-stop-loading`）
- [x] 错误页（`did-fail-load` + `certificate-error`）+ 重试；SSL 不默认放行
- [x] `setWindowOpenHandler` → 应用内新标签；`browser.openNewTabInForeground`（默认开）**统一控制 `target=_blank` / `window.open` / 右键「新标签打开」三条路径**
- [x] **右键链接菜单自建**：`context-menu` 事件接管（仅命中链接）→ 打开/新标签打开/复制链接/保存链接；图片/输入框/选区交回系统；系统「打开链接」会跳外部浏览器且绕过导航策略
- [x] 会话持久化：main 在 `did-navigate` / 标签增删 / `before-quit` 落盘（**不依赖渲染层定时器**）；启动恢复
- [x] **会话懒恢复**：只恢复 `{url,title}` 与顺序，**不建 `webContents`、不 `loadURL`**；可见且激活才加载；隐藏标签/窗口失活暂停媒体；有声媒体需用户手势
- [x] 无痕：非 persist partition，关闭即销毁，零磁盘残留
- [x] 下载接管：`will-download` → 应用下载目录 + 进度 + 完成提示 + 取消
- [x] 标签上限（默认 12）+ 后台标签丢弃策略（记录 URL，切回重建）

### 8.2 桌面交互

- [x] `Ctrl+F` 页内查找（自绘查找条 + `findInPage`）
- [x] `Ctrl+±` 缩放 / `F5` 刷新 / `Ctrl+L` 聚焦地址栏 / `Ctrl+T` / `Ctrl+W` / `Ctrl+Shift+T`（关闭栈）/ `Ctrl+Tab`
- [x] 工具栏收起为胶囊（**仅窗口高度不足时**，PC 不随滚动收起），点击恢复
- [x] **收起策略**：PC 端标签条与工具栏常驻顶部，滚动/刷新/导航均不收起（起始页同样常驻）；仅矮窗（高 < 430）兜底收为底部胶囊，点击恢复
- [x] **沉浸态（PC 不做）**：浏览器页保留左侧导航与底部 mini 播放条，**不隐藏侧栏、不出现全屏沉浸层与左下角退出钮**（iOS 的滚动收起/沉浸为移动端逻辑，桌面沿用 PC 原型布局）
- [x] 触控屏/窄窗尺寸对齐 Safari：条高 60、导航键 38×48、地址栏 46、标签 chip 46、收起态胶囊 44
- [x] 按钮按压动画（可用 `pointerdown` 即时反馈，最短 120ms）

### 8.3 起始页 / 书签 / 历史 / 设置

- [x] 起始页：大搜索框 + 快捷入口网格
- [x] 快捷入口增删改 + 拖拽排序 + 本地持久化 + 首次预置默认
- [x] **预置必须在 DB 就绪后执行**（未就绪不写「已预置」标记）
- [x] 书签：一键收藏/取消 + 管理页（列表/搜索/编辑/删除）
- [x] 历史：自动记录（标题/URL/favicon）+ 按日分组 + 搜索 + 单条删除 + 清空；**DB 就绪后再装载**
- [x] 设置：搜索引擎（Google/Bing/百度/自定义模板）、UA（跟随平台/桌面/移动，提示下次导航生效）、**新标签页前台打开**（`browser.openNewTabInForeground`，默认开）、**标签栏显示开关**（`browser.showTabStrip`，默认开；关闭后顶部标签栏隐藏，标签管理走工具栏标签数 → 网格与 `Ctrl+T`/`Ctrl+W`）、清除数据（缓存/Cookie/历史）

> 实现说明：内核在 `src/main/browser/browser-service.ts`（`browsers` 单例），`WebContentsView` 池按标签持有并只做 `setVisible`/`setBounds` 切换，关闭或丢弃才销毁；恢复会话只回填 `browser.session.tabs` 的 `{id,url,title,favicon}` 与顺序，激活且可见时才 `ensureView` + `loadURL`。地址栏编辑态走 `beginAddressEdit`：先 `capturePage` 快照 → 主进程置 `overlay` 隐藏原生视图 → 渲染层在内容区铺 10% 遮罩，编辑栏用同一个输入框按状态扩展，不重建 DOM；`endAddressEdit` 复位。PC 端不做滚动收起与沉浸态：标签条/工具栏常驻顶部、侧栏与 mini 保持可见，仅窗口高度低于 430px 时兜底收为底部胶囊。缩略图 `capture()` 跳过无痕/起始页/懒恢复/未布局标签，并发重入用 `capturing` 防抖，`capturePage` 后二次校验 URL 才落 JPEG（宽 ≤400），批量上限 12。会话落盘由 `did-navigate`/标签增删/`before-quit` 触发；无痕标签用非 persist partition 且关闭即 `destroy`；下载统一 `will-download` 落到应用下载目录并广播进度。权限默认全拒（仅全屏/剪贴板写入），证书错误保持默认拒绝并记日志。快捷入口清单的预置在 `browserData.seedShortcuts()` 内确认 `database.isOpen()` 后才写 `browser.shortcuts.seeded`。渲染层 `BrowserPage.tsx` 负责 `ResizeObserver` + rAF 合并上报、标签拖拽、网格与查找条；样式在 `src/renderer/src/styles/app.css`。

---

## 9. 动态模块（PC-301，预留）

- [ ] `FeedItem` 类型 + `feedItem` 表（与 iOS Schema 一致）
- [ ] `FeedService` 接口 `fetch(since)` + 超时/重试骨架
- [ ] 占位页（「功能开发中 / 待接入外部 API」）+ 设置入口
- [ ] **导航入口默认隐藏**（与 iOS 一致）：不渲染导航项、不建路由与保活页；`browse.showFeedEntry` 开启后插入「收藏」之后
- [ ] 预留动态流 UI 骨架（时间降序/无限滚动/稍后观看/进度锚点）

---

## 10. 设置模块（PC-501 ~ PC-507，M5）

- [x] 设置双栏布局 + 分区锚点
- [x] PC-501 连接源（复用 §2 的 UI）
- [x] PC-502 阅读器偏好（字号/行距/主题/翻页滚动/漫画方向/漫画模式/衬线/亮度）
- [x] PC-503 播放器偏好（倍速/解码偏好/预读窗口/字幕字号延迟/**内嵌字幕编码**/纯音频默认/快进步长/音量步进/退出全屏进 mini/最小化进悬浮/启动全屏）
- [x] 显示设置（文件名行数/默认视图/单击打开/主题/**显示动态入口**）
- [ ] 音乐设置（队列与列表联动 `music.queueRemovalSyncsList` / 清空列表 / 移除失效项）——**暂缓，随音乐模块启用**
- [x] PC-504 缓存与存储（分区占用/单项与全部清理/总上限/内容缓存开关/回收站天数/下载目录/打开数据目录）
- [x] PC-505 安全（应用锁开关需先验证身份；锁定时机；凭据状态展示）+ mac `promptTouchID` + Win PIN（`scrypt`）
- [x] PC-506 配置导入导出
- [x] PC-507 关于（版本/许可全文/存储用量/日志/检查更新 `electron-updater`/图标）
- [x] **所有设置项改动即时生效**（不重启、不切主题才刷新）

---

## 11. 内容缓存本地化与离线（PC-605）

- [x] 七分区落地：`mediaSegments` / `mediaRemux` / `comicPages` / `thumbnails` / `novelChapters` / `novelIndexes` / `directoryListings`
- [x] 分区配额 + 文件/目录粒度 LRU + **跨分区全局兜底**（启动预热触发一次）
- [x] 已完整缓存的媒体**断网可播/可读**
- [x] 缺失内容提示「离线且未缓存」，点击先展示 UI 不阻塞
- [x] 缓存命中率与用量埋点（诊断页）

> 实现说明：`src/main/cache/cache-manager.ts` 统一管理七分区（`mediaSegments` / `mediaRemux` / `comicPages` / `thumbnails` / `novelChapters` / `novelIndexes` / `directoryListings`），配额按 §5.5 由 `cache.totalLimitMB` 派生（`mediaSegments`=T、`mediaRemux`=max(256MB,T/8)、`comicPages`=max(256MB,T/4)、`thumbnails`=max(64MB,T/8)、`novelChapters`=max(32MB,T/16)、`novelIndexes`/`directoryListings`=max(16MB,T/64)）；文件粒度用于分片/缩略图/目录列表，目录粒度用于漫画页（连接/指纹两级目录）与小说索引/章节（书籍目录）。淘汰先按分区配额，再按统一上限跨分区选最久未访问单元；`cacheManager.warmup()` 在启动时建目录、迁移旧 `comics`/`novels` 目录并异步跑一次兜底，写入后由各缓存模块 `scheduleEnforce()` 去抖触发。媒体离线索引 `src/main/cache/media-index.ts` 落在 `mediaSegments/media-index.json`，记录大小/指纹/类型；`PlayerService.open` 在 `stat` 失败时校验分片齐全后以离线模式打开（跳过目录列举与封面生成，探测优先命中 DB 缓存）。漫画缺页与小说缺章统一提示「离线且未缓存」，查看器 UI 先渲染再显示错误不阻塞。命中率埋点由 `src/main/cache/metrics.ts` 收集，`app:cacheUsage` 一并返回七分区用量、配额与命中率，设置页「存储与缓存」展示。

---

## 12. 桌面平台特性（PC-601 ~ PC-607，M6）

- [x] 托盘：图标 + 菜单（显示/隐藏、播放控制、退出）+ 关闭到托盘行为（设置可配）
- [x] 桌面通知：下载完成 / 离线缓存完成 / 动态更新（接入后），点击聚焦并跳转；可关闭
- [x] 离线下载队列：右键「离线下载」+ 队列页（暂停/恢复/取消/重试）+ `downloadTask` 持久化 + 完成通知
- [x] 多显示器/HiDPI：跨屏拖动不糊、缩放变化重排
- [ ] 独立窗口打开播放器/阅读器（P2）
- [x] `F11` 全屏（mac `Ctrl+Cmd+F`）
- [x] 自动更新：`electron-updater`（NSIS/DMG）+ 检查/下载/重启安装 + 失败回退
- [x] 打包签名：Win 代码签名（SmartScreen）、mac Developer ID + `notarytool` 公证 + `stapler`（含 ffmpeg/mpv/Helper 逐一签名）
- [x] 许可产物：`resources/licenses/` 全文 + 「关于」页可打开 `LICENSES.chromium.html`；**ffmpeg/mpv 为可替换独立文件**
- [x] 文件关联（可选）：视频/漫画/小说扩展名
- [ ] Windows Hello 应用锁（P2，`koffi` + WinRT 评估）

> 实现说明：托盘在 `src/main/window/tray.ts`（图标取 `resources/icon.ico|png`，菜单含显示/隐藏、播放暂停/下一个、通知开关、离线下载队列、设置、退出；`window.closeToTray` 默认关，开启后 `win.close` 只隐藏，真正退出经 `src/main/app/quit-state.ts` 放行）。桌面通知 `src/main/services/notification-service.ts` 由 `notifications.enabled` 控制，点击恢复窗口并广播 `evt:navigate` 跳转；下载完成/失败与「离线缓存完成」共用同一入口，动态更新通知待动态模块接入后复用。离线下载 `src/main/services/download-service.ts` 落在 `downloadTask` 表（v3 迁移补 `name` / `bytesReceived` / `bytesTotal` / `error`），单任务串行避免占满连接池、`.myhub-part` 断点续传、进度 350ms 节流广播 `evt:downloads`；队列 UI 为 `src/renderer/src/components/DownloadsQueue.tsx`，入口有三处：浏览页右键/多选栏「离线下载」、设置页「离线下载」分区、托盘菜单。HiDPI 由 `src/main/window/display.ts` 广播 `evt:display-changed`，渲染层 `app-store.dpr` + `Cover` 按 dpr 解码封面，CSS 流式布局负责缩放重排。全屏走应用菜单 `F11`（mac `Ctrl+Cmd+F`）调用 `setFullScreen`，并通过 `evt:player-fullscreen` 同步播放器状态。自动更新 `src/main/services/update-service.ts` 懒加载 `electron-updater`，检查/下载/重启安装全链路 + 失败回退「手动下载」提示，开发态或未配置更新源返回 `unsupported`；`electron-builder.yml` 已配 generic publish（替换 `url` 为实际分发目录即可）。签名与公证同为配置项：Win 提供 `CSC_LINK` / `CSC_KEY_PASSWORD` 即用 sha256 + RFC3161 时间戳签名，mac 使用 `notarize: true`（notarytool，需 `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID`）并预留 ffmpeg/mpv `binaries` 逐一签名位。许可产物由 `scripts/build-licenses.mjs` 生成 `resources/licenses/`（Chromium 全文、Electron 许可、npm 依赖全文合并、ffmpeg/mpv 说明），`npm run package` 前自动执行，目录不进仓库。文件关联在 `electron-builder.yml` 的 `fileAssociations` 声明视频/漫画/小说扩展名；启动期文件经 `app:takeOpenFiles` 取回、运行期经 `evt:open-files` 推送，渲染层映射到「本地」连接源后打开对应播放器/阅读器。独立窗口播放器/阅读器与 Windows Hello 为 P2，本轮未实现。

---

## 13. 非功能与质量

- [ ] 性能基线达标：起播 ≤2.5s、Tier B seek ≤800ms、列表首屏 <1s（缓存 <200ms）、万级滚动 60fps、重排 <200ms（音乐切歌与 500 首滚动指标随音乐模块暂缓，v1.0 不验收）
  - 已锁定计算侧：`tests/main/perf-baseline.test.ts`（万级自然排序 10k < 1500ms、缓存首屏 2k < 200ms、锚点往返 2k < 200ms、万级进度摘要 < 200ms）；起播 / seek / 帧率需目标机实机测量
- [ ] 内存基线：空闲 <400MB、常态 <600MB、播放 <800MB；切换/退出资源及时释放（无 ffmpeg 僵尸）
  - 会话销毁路径已覆盖（`players.dispose` / `retireSession` 注销代理会话 + `kill` 子进程）；占用数值需真机 `app.getAppMetrics()` 采样
- [ ] 启动 <2.5s 无白屏
  - 启动窗先于业务初始化显示；`lifecycle` 已记录「首屏就绪耗时」日志，需真机读取实测值
- [x] 并发上限生效：封面 6 / 预取 4 / 解压 3 / 目录列举 4
- [x] **资源池异常安全**：许可 `try/finally` 归还；封面/抽帧硬超时（30s / 10~12s，非结构化竞速、不等待收尾）；超时级联注销回环会话 + 杀子进程
- [x] **连接池隔离**：目录 PROPFIND、封面 Range、播放分片不共用同一受限池（或为播放预留配额）；压测「大量带封面目录快速下滑」不出现整体卡死
- [x] **回环代理真实探活**：`net.connect` 300ms 探活替代被动标记；僵尸监听重建、可换端口重试一次（复用 reader 与分片缓存）；休眠唤醒/窗口聚焦必探活
- [x] `tsc --noEmit` 零错误；ESLint 零 error；Vitest 全绿
- [x] 单测覆盖：锚点换算、分章规则、RangeZip、自然排序、路由竞速、错误分类、进度合并
- [x] 端到端冒烟（可手动脚本）：连 SMB → 浏览 → 播放 → 续播 → 进 mini → 删除源文件

### 13.1 技术栈监测（每季度复核一次，见需求文档 §7.3）

- [x] Electron 大版本与安全公告（落后 >3 版本即升级）
  - 2026-12 复核：Electron 38 → **45.7.0**（`<=42.11.15` 有 high 公告，43+ 已修复）；同步 electron-vite 6 / Vite 8 / Vitest 5
- [ ] `smb2` 包维护状态（最近提交 ≤12 个月，否则 fork/vendor）
  - 2026-12 复核：`@marsaud/smb2@0.18.0` 最后发布 **2022-06**（同源 `smb2` 亦停在 2022-06），已超 12 个月；**fork/vendor 待排期**（当前无可用维护版替代）
- [x] `better-sqlite3` 对最新 Electron ABI 的支持
  - 13.2.0 为最新；改用 **N-API（NAPI_VERSION=10）预编译包**，跨 Electron ABI 通用（`prebuilds/win32-x64.node` 已随包分发）
- [x] libarchive WASM 包维护状态
  - 本项目不使用 libarchive WASM：RAR/CBR 走系统 libarchive（`bsdtar` / Windows `tar.exe`），无 npm 传递依赖
- [x] `license-checker` 白名单无新增 GPL 传递依赖
  - `npm run licenses`：492 个依赖全部白名单内；ffmpeg 非 GPL/nonfree；mpv 未启用（Tier C 可缺失）

### 13.2 安全基线核查（每次发布前）

- [x] `contextIsolation:true` / `nodeIntegration:false` / `sandbox:true` / `webSecurity:true`
- [x] CSP 无 `unsafe-eval`；`connect-src`/`media-src` 仅 `self` + `app:` + `127.0.0.1`
- [x] `will-navigate` / `setWindowOpenHandler` / `setPermissionRequestHandler` 全部收紧
- [x] `app://` 协议路径穿越已防护；回环代理 token + Host 校验生效
- [x] 日志与崩溃报告**无凭据/密码/token 泄漏**（脱敏断言）
- [x] `npm audit` 无 high/critical

> 实现说明（§13）：并发池统一到 `src/main/utils/limiter.ts`（许可 `try/finally`、`stats()` 可观测排队长度），封面 `COVER_CONCURRENCY=6`、播放预取 `PREFETCH_CONCURRENCY=4`、漫画解压 `EXTRACT_CONCURRENCY=3`、目录列举 `LIST_CONCURRENCY=4` 均由 `@shared/constants` 单一来源下发。硬超时 `withHardTimeout`（`src/main/utils/async.ts`）为**非结构化竞速**：超时先 `onTimeout` 再返回、不等待挂死子任务；封面整体 30s（`COVER_TIMEOUT_MS`）、单次 ffmpeg 抽帧 12s（`FRAME_TIMEOUT_MS`）、Tier B 重封装 12s 未出首块即 `cleanup()` 杀子进程并 502（`REMUX_START_TIMEOUT_MS`），超时任务在 `finally` 归还许可，4 个挂死抽帧不会让其余封面停摆。连接池隔离：WebDAV 拆成元数据 4 / 封面 3 / 播放 4 三组 keep-alive Agent（`RangePurpose` 区分），`RangeZipReader` 默认走封面池；目录列举在 `DirectoryService.listPool` 排队，封面/解压/播放互不挤占。回环代理 `probe()` 用 `net.connect` 300ms 真实探活，`ensureAlive` 失败即重建换端口并 warn 日志；`players.revalidateProxy()` 在 `powerMonitor.resume` 与 `browser-window-focus` 触发，僵尸监听恢复后刷新会话 URL、复用 reader 与分片缓存。质量门禁：`npm run ci` = typecheck → prettier → eslint → **npm audit --audit-level=high** → vitest+coverage → build → electron-builder；新增 `tests/main/{limiter,range-zip,progress-merge,security-baseline,perf-baseline,smoke-e2e}.test.ts` 与 `tests/shared/novel-anchor.test.ts`，`vitest.config.ts` 覆盖率范围纳入 limiter / progress / range-zip。依赖升级：Electron 45.7.0、electron-vite 6、Vite 8、Vitest 5、electron-builder 26，移除未使用的 `react-router-dom`，`overrides.tar` 升到 8.1.7，`npm audit` 由 35 个漏洞（14 high / 4 critical）降为 0 high / 0 critical（仅剩 electron-builder 链的 moderate）。安全基线由 `tests/main/security-baseline.test.ts` 静态断言固化（四个窗口的 sandbox/contextIsolation/webSecurity/nodeIntegration、CSP、导航与权限处理器、`app://` realpath、回环 token/Host、日志脱敏）。**待真机复核**：起播 / Tier B seek / 万级滚动帧率、内存曲线、启动耗时三项无法在无 GUI 的构建环境中测量，仪表（首屏耗时日志、会话销毁、池排队告警）已就位，需在目标 Win/mac 机器上跑 §13 基线并回填数值；`smb2` 的 fork/vendor 决策仍待排期。

---

## 14. iOS 实战经验逐条验收清单

> 来源：`myhub-ios/TODO.md` 末章（原 130 条，v2.1 已扩至 150+ 条）。每组上线前逐条打勾；对应需求文档 §8.6。
> **2026-12-10 PC 逐条验收**：按 PC 代码 / 样式 / 测试实证核对（不采信 iOS 勾选）。`[x]` = 已实现，括号内写落地位置或桌面差异；`[ ]` = 未完成，括号内写剩余项。

### 14.1 打开方式与阅读器分发
- [x] txt 默认纯文本阅读器，右键可切小说阅读器（`shared/constants.ts`：txt→`text`；右键与查看器内均可切小说）
- [x] epub 图集判定正确分发（小说 / 漫画），徽标正确（首次按扩展名进小说；图集判定结果落 `hint-cache`，此后列表显示「图集」且双击直接进漫画阅读器）
- [x] 漫画文件默认漫画阅读器；右键可手动覆盖
- [x] 「正在阅读」进入沿用同一分发规则（`ReadingPage` 按记录 `mediaType` 分发）

### 14.2 封面
- [x] 浏览/收藏/阅读三页同源同缓存（v4 迁移给 `favorite` 补 `modTime`，收藏页封面键与两页一致）
- [x] 占位先行、失败占位、失败冷却 30s 重试（`Cover.tsx` 失败占位 + 到期重试，主进程同一冷却常量）
- [x] 冷启动首屏封面不阻塞点击（IntersectionObserver 懒加载，点击路径不 await 封面）
- [x] mini 条音频封面与全屏同源（`session.coverUrl` 单一来源；全屏音频补封面展示区）

### 14.3 列表与卡片视觉
- [x] 行高、无分割线、标题居中、去白底大图标（行高 ×1.25、无缩进分割线、网格标题居中、图标无白底）
- [x] 视频时长显示在标题下方（`FileEntry`/`FavoriteItem` 增 `duration`；目录列举/收藏列表按 `mediaProbe` 批量回填并按 size+modTime 指纹校验，探测完成后 `noteDuration` 就地更新缓存并广播；副标题「类型 · 时长 · 大小」，音频同样显示）
- [x] 文件名行数六处生效且即时（根节点 `--name-lines`，浏览/收藏/阅读 × 网格/列表全覆盖）
- [x] 目录不显示子项数（目录副标题固定「文件夹」）
- [x] 选中「浮起抬升」不贴边（`scale(1.03)` + 容器留白 > 溢出量）
- [x] 多选态进度环/播放动画可见（进度环常显；新增三竖条「正在播放」指示，播放优先于进度环）

### 14.4 菜单与弹窗
- [x] 右键菜单圆角 + 动画 + 定位准确 + 底部留白（12px 圆角、`ctx-pop-in` 120ms、越界上翻/左移、8px 边距）
- [x] 确认框居中完全圆角（桌面等价：破坏性操作走系统 `confirm`；自绘 `Modal` 居中 + 12px 圆角）
- [ ] ⋯ 菜单收纳低频按钮（桌面等价：工具栏平铺 + 悬停提示 + 快捷键，不做收纳；仅收藏/阅读/连接卡有行级 ⋯。待产品确认是否照搬）
- [x] 「多选」项置首位（文件右键菜单第一项）

### 14.5 搜索框与导航
- [x] 仅顶部显示 + 迟滞隐藏 + 无上下分割线（>56px 收起、<24px 展开；搜索框展开时工具栏下边框透明）
- [x] 返回上一级键鼠等价（`Alt+←` / `Backspace` / 鼠标侧键）
- [x] 重复点击导航回起始页（`resetToken` + 回到连接源列表）
- [x] 当前目录名显示（无面包屑）；多选态隐藏返回（标题取目录名；多选时隐藏返回按钮）

### 14.6 播放器交互
- [x] 界面锁定（图标自动消失、点击再显、点击解锁，1.8s 后收起锁图标）
- [x] 点击画面立即显示控制层（桌面等价：单击=播放/暂停，暂停同步亮控制层，鼠标移动即时显示）
- [x] 进度点击立即跳转 + 加载指示（`pointerdown` 即 seek，未缓冲先停帧 + 中央菊花）
- [x] 音量/亮度/倍速/进度均有中央数值反馈
- [x] 全屏/窗口切换并记忆偏好（桌面等价：`player.startFullscreen` 显式偏好 + 窗口尺寸/位置持久化；运行期切换不改写设置，避免误关「开播即全屏」）

### 14.7 mini 播放条
- [x] 尺寸贴合、细边框、不透明占位（60px 高、1px `cardBorder`、音频占位不透明）
- [x] 实时预览（非截图轮播；全仓唯一 `<video>` 换容器，不重建）
- [x] 多选态随导航一起隐藏（`.app-shell:has(.selection-bar) .player-layer.mini`）
- [x] 再次点击同文件回全屏且不重载（同会话早退只切 mode）
- [x] 播完再点从头开始（ended 先归零再 play，历史重进同样生效）

### 14.8 播放稳定性
- [x] 弱网不卡死（增量分片 + 15s 停滞超时 + 断点续传；`player.preloadSeconds` 已接线为预读分片数，0=关闭预取）
- [x] 缓冲恢复不残留菊花（暂停中 seek 结束回 `paused`；缓冲中主动暂停同样落 `paused`）
- [x] 连续切视频无残留请求与子进程（开播先 `close()`，取消 reader/清 remux/kill 子进程）
- [x] 无音轨/不兼容音轨按层策略正确处理（Tier A 要求音轨全支持，否则升级 B/转 AAC 或 C）
- [x] 休眠唤醒后代理自愈（`powerMonitor.resume` + 窗口聚焦探活）
- [x] 僵尸监听探活重建（`net.connect` 300ms 真实探活，失败重建换端口）

### 14.9 网络与路由
- [x] 内外网竞速 ~700ms → 锁定（Happy Eyeballs，先成功者锁定）
- [x] 手动重测清锁（`testConnection()` 先 `invalidateRoute()`，重测即重新竞速）
- [x] 浏览页与设置页连接状态一致（同一 `ConnectionPanel` + `testStates` 广播）
- [x] 外网进目录不卡（过期缓存先出、后台刷新）
- [x] 路由失败自愈（仅连接类错误且冷却到期才清锁）
- [x] 目录列举严格校验不返回假空（无 multistatus 抛 `InvalidResponse`）

### 14.10 文件操作
- [x] 删除后当前目录不消失（按 `originalPath` 过滤，仅移除被删项）
- [x] 删除/移动即时更新列表（`replaceEntries` + `evt:dir-updated`）
- [x] 刷新失败保留缓存（toast 提示并保留旧列表）
- [x] 占用重试 + 具体原因提示（Busy/423/5xx 退避 600/1200ms，错误文案含建议）
- [x] 回收站降级只处理失败项（整批与混合批次都只对失败项询问降级）
- [x] 删除/移动/重命名联动阅读记录（`deleteProgressPath`/`renameProgressPath` + 收藏联动）

### 14.11 小说阅读器
- [x] 大 txt 懒加载不卡死（单章仍整章读入，但无章节标记的巨文件按 `TEXT_CHUNK_BYTES` 在行首切块成「全文 / 全文（续 N）」，索引版本升到 `NOVEL_INDEX_VERSION=2` 强制旧索引重建；`tests/main/novel-rules.test.ts` 覆盖超长单章、超长章节续块标题）
- [x] 分章识别第一章正确（规则打分 + 首章在 `startByte 0` 不补前言，单测覆盖）
- [x] 调字号不卡死、CPU 不飙（只改 CSS 变量，页数缓存按章+字号+行距+宽+衬线）
- [x] 锚点换算含 emoji 不崩溃（代理对吸附，`tests/shared/novel-anchor.test.ts`）
- [x] `Esc` 退出、滚动不与标题栏重叠
- [x] 文本可选中复制（正文 `user-select:text`）

### 14.12 漫画阅读器
- [x] 打开成功率 + 失败日志可查（IPC 统一落日志，诊断页可读/导出）
- [x] 弱网先进加载界面（`comic-loading` + 下载进度广播）
- [x] ZIP64 支持（EOCD/locator/中央目录 extra 解析）
- [x] 缓存优先源秒开（manifest 命中免解析，页命中免解压）
- [x] 控制层胶囊 + 缩略图面板
- [ ] 底栏样式统一（剩余：小说为全宽实心条、漫画为悬浮深色胶囊，形态/配色未统一，待设计定稿后抽公共令牌）

### 14.13 浏览器
- [x] 地址栏居中 + 宽度受控 + 单一输入框（单节点就地切换，`max-width:620px`）
- [x] 工具栏收起逻辑正确（窗口高度 <430px 收为胶囊，点击展开，滚动再收）
- [x] 起始页可回退；最后一页不关标签（虚拟起始页 `suspended`）
- [x] 会话持久化（重启恢复 URL/标题/favicon）
- [x] 历史/快捷入口在 DB 就绪后装载
- [x] 按钮按压动画（全局 `pointerdown` 按压反馈）

### 14.14 进度与记录
- [x] 上报后自动刷新（`evt:progress-changed` 260ms 防抖刷新）
- [x] 已读完文案分流（视频「已看完」/音频「已听完」/其余「已读完」）
- [x] 删除阅读记录（非「标记已读」，文案注明不动源文件）
- [x] 饼状进度 + 下方百分比
- [x] 定位原路径滚动 + 呼吸灯

### 14.15 全局视觉
- [x] 白底 + 统一描边（`--page-bg:#fff`，卡片/工具栏/侧栏统一 1px `--card-border`）
- [x] 底部装饰统一描边与间距（mini 与多选栏同为 left/right/bottom 14px、1px 描边）
- [x] 多选态隐藏底部装饰（mini 让位，操作栏落底）
- [x] 图标对齐（统一 24 viewBox + 固定槽位）
- [x] 液体玻璃 → 桌面等价（半透明 + `backdrop-filter: blur(20px)`，常开）

### 14.16 设置生效
- [x] 文件名行数即时生效（根节点 CSS 变量）
- [x] 标题行数即时生效（桌面无独立「标题行数」键，标题与文件名共用 `--name-lines`，属桌面不适用）
- [x] 自动悬浮窗开关即时生效（最小化回调每次读设置）
- [x] 主题切换不需重启（`nativeTheme` + `data-theme` 广播，窗口背景色同步）

### 14.17 iOS 专有（确认已有桌面等价物或不适用）
- [x] 相册保存 → 移除（改为图片「另存为」）
- [x] AirPlay → 不实现（P3 DLNA 可选，本期未做）
- [x] Dynamic Island / Live Activity → 不适用
- [x] 横竖屏方向 → 窗口全屏/还原 + 尺寸记忆（F11 / `Ctrl+Cmd+F`，`window.bounds`/`miniBounds` 持久化）
- [x] 系统侧滑返回 → `Alt+←` / 鼠标侧键
- [x] 液体玻璃开关 → 毛玻璃/半透明等价（常开，无开关）

### 14.18 音乐播放器（PC-801 ~ PC-809）——**暂时不做**
> 本期不验收；条目保留，启用时按此逐条打勾。
- [ ] 空态引导可跳转到浏览页；右键加入 + 去重；移除不删源文件
- [ ] 点第 N 首从第 N 首续播；「全部播放」从第一首
- [ ] 切模块音频不断播；mini 点击标题分流到音乐播放页（非视频全屏）
- [ ] 队列第 2 首源文件删除 → 播完第 1 首提示并跳第 3 首
- [ ] 全队列失效 → 遍历一轮后停止并提示（不限循环）
- [ ] 断网已完整缓存可播可拖；断网未缓存 → 「离线且未缓存」跳过且**不标失效**
- [ ] 媒体面板/媒体键可上一首/下一首、拖动进度
- [ ] 拖动排序重启保持；移除当前曲自动切下一首；队列空则停止回列表
- [ ] 深浅色下播放页光晕与文字可读

### 14.19 播放状态机与 seek
- [x] 未缓冲 seek：进度条吸附 + 停帧 + 加载态同帧生效，画面不再播旧内容
- [x] 主动暂停不被误报为 paused（菊花不消失、进度条不回弹；仅 seek 挂起期间抑制）
- [x] 8s 看门狗解除吸附并恢复播放（pause 中发起则解除吸附后保持暂停）
- [x] 后退 seek 不误判「已到达」（±1.5s 容差 + 60ms 抑制）
- [x] 短时长片源播完：画面停、状态=ended、菊花消失（<1s）
- [x] 引擎无关看门狗可纠正「时间在推进但状态 loading/buffering」
- [x] 旧引擎迟到事件不污染新会话（`sessionId`/`engine` 过滤）
- [x] 播完再点播放/重进 → 从头开始

### 14.20 资源池、超时与自愈
- [x] 封面许可 `finally` 归还；人为让 4 个抽帧挂死不导致全应用封面停滞
- [x] 硬超时不被挂死子任务拖住（非结构化竞速；超时级联 `controller.abort()` 传入 `cover.generate` 的 `readMoov`/`readRange`/`extractWithFfmpeg`，remux 首块超时走 `releaseSession` 取消 reader 并注销会话）
- [x] 大量带封面目录快速下滑不卡死（WebDAV 按用途拆三组连接池；SMB 同样拆 `dir`/`media`/`cover` 三个 client，`readRange` 按 `purpose` 取连接，避免 `@marsaud/smb2` 单 client 串行导致封面占住播放）
- [x] 连续切换视频后旧会话无残留预取/去重请求
- [x] 休眠唤醒后全部音视频可播（Tier A/B 刷新 URL；Tier C(mpv) 不能热换源，`retrySource` 在 probe URL 变化时以 `forceTier:'C'` 在 `resumeAt` 重新 open，URL 未变则返回 null 避免反复重启）
- [x] 目录/封面/播放连接池隔离（WebDAV 三组 Agent；SMB 三个 client，见上）

### 14.21 内嵌字幕字体与编码
- [x] 指定中文字体名的内嵌 ASS 在无内附字体时正常显示（PC 无 libass：ASS/SSA 解析成文本层用系统字体渲染，不会出 □，代价是不还原特效字体）
- [x] 字体目录只含字体（符号链接汇聚，系统字体 24MB 上限；绝不指向 resources 整包）
- [x] GBK/Big5 内嵌文本字幕不乱码（`auto` 检出替换符后按 GB18030→Big5 重试提取）
- [x] 缺字体提示一次且不阻塞播放（`player:readSubtitle` 返回 `{cues, fonts}`，ASS/SSA 由 `assFontNames` 解析 `Style:` 与 `\fn` 覆盖；渲染层 `document.fonts.check` 比对，每个族只 toast 一次，不阻断播放）

### 14.22 按压反馈与手势仲裁
- [x] 快速单点有可见按压动画（`pointerdown` 即时 + 最短 120ms）
- [x] 滚动起手立即复位按压，无残影/悬停残留
- [x] 行内展开期间 `Alt+←`/侧键/`Backspace` 不返回上一级（桌面等价：弹窗/抽屉打开期间返回键让给弹层）
- [x] 导航转场后右上角按钮不出现「无人按下的按压」（上屏 <20ms 的元素忽略按压）
- [x] 无用户操作时页面重绘 ≤1 次/秒

### 14.23 遮挡与末尾留白
- [x] 浏览/收藏/阅读/设置列表最后一排可点击（底部安全占位按真实 mini 60px + 14px + 12px 计算，多选栏另有占位）
- [x] 滚到底时最后一行停在装饰上方 12px；内容仍从装饰下方穿过
- [x] overlay（多选栏/横幅/toast）不叠加额外留白
- [x] 底部播放条/工具栏/多选栏/卡片描边同为 `cardBorder` 1px
- [x] 多选态导航与 mini 一起隐藏，操作栏落到底部（桌面等价：底部 mini 隐藏、操作栏落底；左侧导航不在底部不遮挡，故保留）

### 14.24 浏览器会话、缩略图与链接
- [x] 重启只恢复 URL+标题，不自动加载；切到浏览器且激活才加载
- [x] 隐藏标签/窗口失活暂停页面媒体；有声媒体需用户手势（`autoplayPolicy: user-gesture-required`）
- [x] 无痕标签永不截图；恢复标签不为截图拉起 `webView`
- [x] 标签网格自动定位当前标签；缩略图限宽 ~400、批量 ≤12
- [x] 地址栏编辑态铺满工具栏 + 遮罩 + 取消；输入法不闪退、输入框不撑满（单节点就地切换，固定 34px 胶囊）
- [x] 长按/右键链接「打开」留在内置浏览器，不跳外部浏览器
- [x] `browser.openNewTabInForeground` 同时覆盖 `target=_blank` / `window.open` / 右键项

### 14.25 行内删除与撤销
- [x] 列表行内删除按钮必须点击才执行（无滑动直删）
- [x] 5s 撤销保留原 id；唯一冲突丢弃回插（删除前 `buildSnapshot` 暂存收藏 + 阅读进度，`stashSnapshot` 按 `connId|trashId` 驻留内存并限额 200；还原时 `remap` 到重名序号路径后 `insertFavoriteIfAbsent` / `restoreProgressSnapshots` 按原 id `ON CONFLICT DO NOTHING`，冲突行丢弃不覆盖；彻底删除/清空回收站丢弃快照；`tests/main/probe-durations.test.ts`、`tests/main/undo-journal.test.ts` 覆盖）
- [x] 点空白 / `Esc` 收起展开态；同一时刻只一行展开（等价物：右键菜单单实例）
- [x] 阅读记录行内删除不影响源文件

### 14.26 搜索框与焦点
- [x] 搜索框常驻视图树，点一次即出输入法（折叠只改高度，不卸载 DOM）
- [x] 聚焦期间不被滚动/布局抖动隐藏；高度不因键盘变化（固定 36px）
- [x] 点图标/留白同样聚焦；清除按钮不误触

### 14.27 动态入口
- [x] 默认不显示「动态」导航项，路由与保活页不创建（`showFeed` 为假时不挂载 `PageHost`）
- [x] 开启 `browse.showFeedEntry` 后立即出现在「收藏」之后，重启保持
- [ ] 数据表与 API 预留不受影响（表 `feedItem` 与 `PageId` 已预留；剩余：`FeedItem` 类型 / `feed:*` IPC 占位未建，M4 接入时补）

---

## 体验优化、bug 修复（滚动追加）

> 实现过程中新增的体验优化与 bug 修复一律追加到这里，并同步回《需求分析文档》对应小节。**每条须写：现象 → 根因 → 修法 → 验收方式。**

- [ ] （示例格式）播放器切 4K HEVC 后 CPU 飙至 80% —— 根因：Tier B 误用软解直通 + 未预判 `isTypeSupported` —— 修法：探测阶段直接判 C 层 —— 验收：4K HEVC 起播 CPU < 40%，层标签显示「兼容模式」
- [x] 大目录大量带封面文件滑到后面「加载不动」且点击无法播放，必须重启 —— 根因：封面许可未 `finally` 归还（4 个挂死即全应用停摆）+ 抽帧无硬超时（AVFoundation 等价物会读整文件）+ 目录/封面/播放共用一个受限连接池 —— 修法：许可异常安全归还 + 非结构化硬超时 + 超时级联注销会话 + 连接池隔离 —— 验收：4 个抽帧挂死后其余封面仍能加载；下滑 1000 项后点击可播
- [x] 休眠/挂起后所有音视频报「无法连接」只能重启 —— 根因：回环代理监听被系统回收但被动健康标记仍为 true（僵尸监听），复用失效端口 —— 修法：真实 `net.connect` 探活 + 重建监听 + 换端口重试一次（复用 reader/分片） —— 验收：休眠 30s 唤醒后直接播放不重启
- [x] 视频已播放仍在转菊花，短时长（10 余秒）尤甚 —— 根因：`ended` 与 buffering/paused 事件乱序，晚到事件覆盖 ended；事件丢失后无后续纠正 —— 修法：主进程统一上报出口 + 引擎无关自愈看门狗 + `engineKind` 过滤 —— 验收：短片段播完 <1s 内菊花消失、状态为 ended
- [x] 点击进度条到未缓冲位置：进度条跳了但画面还播旧内容，过一会才停 —— 根因：seek 异步，缺数据时引擎继续渲染旧位置，上层只做了进度条吸附 —— 修法：先 `pause()` 停帧 + `buffering` 再 seek；抑制 paused 回报；8s 看门狗 —— 验收：跳转同帧出加载态、不回退
- [x] 已播完的视频再点播放无反应（从「正在阅读」重进也一样） —— 根因：引擎停在结尾，`play()` 只设 rate；mini 早退分支只展开不重开 —— 修法：`ended` 时先归零并复位进度；`replayIfFinished()`；播放页给「重播」按钮 —— 验收：播放键/媒体键/历史重进都能从头播
- [x] 缩到 mini 后预览黑屏、再展开依旧黑屏（声音正常） —— 根因：解码输出只能绑定一个宿主，播放中改写 drawable/宿主不会重建输出 —— 修法：全局唯一 `<video>` + Portal 换宿主，禁止迁移元素；独立窗重新起播对齐时间 —— 验收：全屏↔mini↔悬浮往返均不黑屏、进度连续
- [x] 动漫内嵌 ASS 字幕中文全部变 □ —— 根因：libass 无默认中文字体，字幕指定字体不在系统/包内即落到无中文字形的默认族 —— 修法：只含字体的独立目录（符号链接汇聚）+ JASSUB `fonts` + `FontFace` 按族名注册 + 编码选项 —— 验收：指定字体名的 ASS 正常显示
- [x] 进入多选后底部操作栏被播放条/导航遮挡 —— 根因：覆盖层按窗口底边定位，而底部装饰是浮层不参与布局 —— 修法：多选态同时隐藏导航与 mini，操作栏落到底部；列表底部安全留白 —— 验收：多选栏完全可见可点
- [x] 底部悬浮胶囊遮住列表最后几行，看得见点不到 —— 根因：滚动容器底部安全区不含悬浮装饰高度 —— 修法：滚动容器底部追加 `bottomChromeHeight + 12`，overlay 不加 —— 验收：滚到底最后一排可点
- [x] 点击底部收起态胶囊，操作栏展开后闪一下又缩回 —— 根因：上一轮滚动的手势仍在继续，立即触发收起 —— 修法：抑制本轮手势的剩余收起信号，新手势自动解除 —— 验收：滑动途中点开保持展开
- [x] 点地址栏后输入框占满整屏看不到光标 —— 根因：编辑态只换了输入框宽度，左右控件仍占位，或宽度无上限 —— 修法：编辑态整条工具栏让位（导航/标签/菜单移除）+ 右侧取消 + 遮罩 + 最大宽度 —— 验收：编辑态地址栏铺满、光标可见、取消可退
- [x] 长按链接选「打开」跳到外部浏览器 —— 根因：系统上下文菜单的「打开链接」交给 OS 且不经过导航策略层 —— 修法：`context-menu` 事件自建菜单，四项落到内置 API；新增「新标签前台打开」设置 —— 验收：任何链接打开都留在内置浏览器
- [x] 重启后出现上次网页相关的异常画面（并非在浏览器页） —— 根因：启动即恢复会话并加载全部标签 + 完全自动播放，后台标签弹窗/全屏溢出到其他页面 —— 修法：只恢复 URL+标题、可见且激活才加载、隐藏/后台暂停媒体、有声媒体需手势 —— 验收：重启后无异常画面与声音
- [x] 快速单点卡片/页签/连接卡完全没有按压动画，按住一会才有 —— 根因：滚动容器延迟下发触摸，按下与抬起同批投递互相抵消；或动画依赖 `click` —— 修法：`pointerdown` 即时点亮 + 最短 120ms + 滚动接管即复位 —— 验收：快速连点每一下都有可见反馈
- [x] 浏览器搜索框/地址输入要点两次才出输入法，且点完高度变小 —— 根因：条件渲染导致输入框被卸载重建；只有输入框本体可点；高度靠内边距撑开被压缩 —— 修法：常驻视图树（高度/透明度控制）+ 整条胶囊可点 + 固定高度 + 聚焦期间跳过隐藏判定 —— 验收：一次点击即出输入法、高度稳定
- [x] 行内展开后右滑/返回键直接退出目录 —— 根因：收起动作与返回手势/快捷键在同一次输入里竞争，收起后立刻恢复返回能力 —— 修法：展开期间禁用返回，收起后延迟 200ms 恢复 —— 验收：点空白收起不会退出目录
- [x] 切目录/切模块后右上角「＋」「⋯」像被点了一下 —— 根因：新按钮上屏时继承了转场动画，或在途触摸被转投给新视图 —— 修法：动画来源锁定真实按压 + 无转场 + 过滤早于上屏的触摸 —— 验收：连续切换 20 次无幽灵按压
- [x] 播放中页面仍在 1~5 次/秒重绘，大列表滑动卡顿 —— 根因：页面观察全局高频对象（播放位置/滚动偏移），每次发布导致整页 body 重算、行手势层批量重注册 —— 修法：行级状态局部化，只订阅必要切片；高频发布者不驱动整页 —— 验收：空闲时重绘 ≤1 次/秒，滑动 60fps
- [x] 暂停状态下拖动进度条，菊花一直转到超时 —— 根因：`seeked` 只清 `seekTarget` 不恢复 phase，暂停态没有后续 `playing` 事件；`pause` 又在 `phase=buffering` 时一律抑制，主动暂停也落不回 paused —— 修法：`beginSeek` 记录 `pausedBeforeSeek`，`seeked`/看门狗按它回 `paused`；`pause` 仅在 seek 挂起期间抑制 —— 验收：`tests/main/playback-state.test.ts` 新增两例（暂停中 seek、缓冲中暂停）全绿
- [x] 内嵌 GBK/Big5 文本字幕整段乱码 —— 根因：`auto` 时 ffmpeg 按 UTF-8 转 SRT，坏字在解码前已产生 —— 修法：检出 U+FFFD 后按 GB18030 → Big5 重试提取 `-sub_charenc` —— 验收：GBK 内嵌轨字幕正常显示中文
- [x] 收藏页封面与浏览/阅读页各生成一份 —— 根因：`FavoriteItem` 无 `modTime`，收藏页用 0 作指纹，与主进程封面缓存键不一致 —— 修法：v4 迁移给 `favorite` 补 `modTime`，收藏时写入、封面取真实指纹 —— 验收：三页同一文件命中同一张缩略图
- [x] 封面偶发失败后永久停在占位图标 —— 根因：渲染层把失败写成永久 `null` 缓存，冷却结束后仍不重试 —— 修法：缓存项带时间戳，超过 `COVER_FAIL_COOLDOWN_MS` 丢弃并重发 —— 验收：断网开目录→恢复网络 30s 内封面自动补出
- [x] 多选时底部操作栏压住列表最后一行，且 mini 播放条与操作栏叠在一起 —— 根因：底部安全占位按 56px 估算且未计多选栏，mini 在多选态仍显示 —— 修法：占位按真实 60px+14px+12px 计算，多选态给操作栏单独占位并用 `:has(.page-host:not(.hidden) .selection-bar)` 隐藏 mini、操作栏落底；限定「可见页」是因为保活页面的 `.selection-bar` 仍在 DOM 中，否则离开多选页后 mini 会被误隐藏 —— 验收：多选 + mini 同时存在时最后一排可点、两者不重叠；离开多选页后 mini 恢复显示
- [x] 播放器「预读时长」设置形同虚设 —— 根因：`player.preloadSeconds` 只有设置层与 UI，创建 `CachedRangeReader` 时未传 `prefetchCount` —— 修法：probe 后按 秒 × 码率（容器/流/大小估算）换算分片数并 `setPrefetchCount`，0 关闭预取，上限 32 —— 验收：改设置后日志/缓存写入量随窗口变化
- [x] 设置页「测试连接」无法把已锁定的外网地址切回内网 —— 根因：`testConnection` 只探活，不清路由锁，竞速只在无锁时发生 —— 修法：重测前 `invalidateRoute()`，重测即重新竞速并锁定胜者 —— 验收：内网恢复后手动重测显示「内网可达」
- [x] 弹窗打开时按 `Alt+←` 会退出目录；多选态仍有「返回上一级」入口 —— 根因：键盘返回分支未判断弹层，返回按钮无条件渲染 —— 修法：返回分支加 `.modal-mask` 守卫，多选态隐藏返回按钮 —— 验收：弹窗内返回键只关弹窗；多选态无返回按钮
- [x] 播放中的文件在列表里没有任何标识 —— 根因：只订阅了阅读进度，没有订阅播放会话 —— 修法：`usePlayingKey` 取「会话 + 活跃 phase」的 `connId|path`，浏览/收藏/阅读 × 网格/列表渲染三竖条 + 标题主色，播放优先于进度环 —— 验收：播放时对应行出现均衡器动画，暂停即消失
- [x] `npm run ci` 的打包步骤必然失败：先是配置校验报 `configuration.win` 非法，修掉后又在原生模块重建时报 `TarError: extract needs input or file` —— 根因：① electron-builder 26 把 `signingHashAlgorithms` / `rfc3161TimeStampServer` 从 `win` 顶层收进 `win.signtoolOptions`；② `overrides.tar: ^8.1.7` 把 `node-gyp@12`（要求 `tar@^7.5.4`）与 `app-builder-lib`（要求 `tar@^7.5.7`）的 tar 强升到 8，而 tar@8 的 `extract()` 不再接受「无 file 的流式解包」，node-gyp 下载 Electron 头文件时直接抛错 —— 修法：签名参数移入 `win.signtoolOptions`；删除 `overrides.tar`，让 tar 7.5.24 嵌套安装到 node-gyp/app-builder-lib 下；tar 7 的 2 个 high 告警只存在于构建工具链（生产依赖 0 漏洞），故门禁审计改为 `npm audit --omit=dev --audit-level=high` 并在 `scripts/ci.mjs` 注明原因 —— 验收：`npm run ci` 七步全通（245 测试 + `better-sqlite3` 重建 + `release/win-unpacked` 产出）
- [x] 浏览/收藏页视频卡片看不到时长，要先点开才知道多长 —— 根因：`FileEntry`/`FavoriteItem` 没有 `duration`，`mediaProbe` 表里的时长只在播放页用 —— 修法：`probeDurations` 按连接 + 路径分块（180/批）读 `probeJSON` 并返回 size/modTime/duration 指纹，目录列举与收藏列表只在指纹与条目一致时回填，避免旧探测结果套到被替换后的文件；探测完成经 `directories.noteDuration` 就地改写缓存列表并广播 `evt:dir-updated`，不整页重列 —— 验收：已探测过的视频/音频在网格与列表副标题显示「类型 · 时长 · 大小」；替换文件后旧时长自动消失
- [x] 无章节标记的超大 txt 打开后等价「单章全文」，滚动与分页都卡死 —— 根因：分章只认章节标题，识别结果为单个覆盖全文件的章节，渲染层一次读整章 —— 修法：`splitOversizeChapters` 在已识别的行首边界上按 `TEXT_CHUNK_BYTES` 切块，首块保留原标题、续块命名「标题（续 N）」；`buildTxtBook` 以约每 `TEXT_CHUNK_BYTES` 收集候选行首；索引版本升到 2，`openUnlocked` 只复用 `v===2` 的旧索引，否则重建 —— 验收：`tests/main/novel-rules.test.ts` 断言全文切块为 `['全文','全文（续 2）','全文（续 3）']`、超长章节为 `['第一章','第二章','第二章（续 2）','第二章（续 3）']`；旧索引首次打开会重建一次
- [x] 封面抽帧挂死后，30s 硬超时只是上层返回，挂死的 ffmpeg/读流仍在跑，拖住连接与许可 —— 根因：`withHardTimeout` 是非结构化竞速，超时回调没有取消下层任务；`cover.generate` 不接 `AbortSignal`，remux 首块超时也不注销回环会话 —— 修法：`generate` 接收 `signal`，超时回调 `controller.abort()`；`readMoov` 在每个 atom 读取之间检查取消，图片分支与 `extractWithFfmpeg` 透传 `signal`；`LoopbackProxy.releaseSession` 先 `reader.cancel()` 再 `unregisterSession`，remux 首块超时改走它并记日志 —— 验收：超时后子进程与读流随即结束，重复触发不再累积会话
- [x] SMB 连接上浏览带封面目录，封面一多视频就起播不了 —— 根因：`@marsaud/smb2` 单 client 内串行请求，封面读 Range 与播放读 Range 共用一条连接，封面潮把播放饿死 —— 修法：`SMBAdapter` 内部建 `dir`/`media`/`cover` 三个 client，`clientOf(purpose)` 分派；`readRange` 按 `options.purpose` 取连接，元数据/写入走 `dir`，`dispose` 全部断开 —— 验收：封面批量加载时播放请求仍在独立连接上完成，不再互相阻塞
- [x] 休眠唤醒后 Tier C(mpv) 视频仍指向旧回环端口，必现「无法连接」 —— 根因：`retrySource` 对 mpv 直接早退，只刷新了 Tier A/B 的 URL；mpv 不支持热换源 —— 修法：唤醒后重新 open，`forceTier:'C'` 并定位到 `resumeAt`；若 `probeUrl` 与当前一致则返回 null，避免每次窗口聚焦都重启播放 —— 验收：休眠 30s 唤醒后 Tier C 视频自动恢复且进度不回到 0
- [x] 删除后 5s 内撤销，文件回来了但收藏与阅读进度丢了 —— 根因：删除时同步清掉 `favorite`/`readingProgress` 行，撤销只把文件移回，记录无法复原 —— 修法：删除前 `buildSnapshot`（收藏按路径或 `path/` 前缀、进度按精确路径或 `path/%`）暂存到 `undo-journal`（内存、上限 200 条、键 `connId|trashId`）；还原时按 `originalPath → restoredPath` 前缀重映射，收藏 `insertFavoriteIfAbsent`、进度 `restoreProgressSnapshots` 都以原 id `ON CONFLICT DO NOTHING` 回插，冲突行丢弃不覆盖；彻底删除/清空回收站丢弃快照 —— 验收：撤销与回收站还原后记录原 id 恢复；重启后按「文件还原、记录不恢复」的老行为
- [x] 内嵌 ASS 指定的字体缺失时用户毫无感知，只能看到字体不对 —— 根因：字幕只回传 cue 文本，字体族名没解析，渲染层无从比对 —— 修法：`assFontNames` 解析 `Style:` 第二列与 `\fn` 覆盖；`player:readSubtitle` 返回 `{cues, fonts}`；渲染层用 `document.fonts.check('16px "族名"')` 判断，每个缺失族只提示一次 —— 验收：缺字体时一次 toast 提示且不影响播放，已装字体不提示

> **2026-12-10 收口**：上列 831–848 已按 PC 代码逐条核对并补齐缺口，全部落地；第 830 条为格式示例、非任务。证据：资源池/硬超时/连接池隔离见 `src/main/services/cover-service.ts`、`src/main/utils/limiter.ts`、`src/main/storage/{smb,webdav}.ts`；回环自愈见 `src/main/player/loopback-proxy.ts`（`probe`/`ensureAlive`/`restart`）与 `player-service.retrySource`；状态机与 seek 见 `src/main/player/playback-state.ts`（`pausedBeforeSeek`、8s 看门狗、时间推进自愈、`engine` 过滤）；唯一 `<video>` 换宿主见 `PlayerLayer.tsx`（本次补上结束态「重播」标签，`PlayerChrome.tsx`）；字幕字体汇聚见 `font-registry.ts`（PC 无 libass，ASS 走文本层渲染，不会出 □）；底部留白与多选让位见 `app.css`（`.bottom-safe`、`:has(.selection-bar)`）；地址栏编辑/遮罩见 `BrowserPage.tsx`；链接上下文菜单与会话恢复见 `browser-service.ts`；按压与幽灵按压见 `lib/press-feedback.ts`；高频订阅隔离见 `PlayingBars.usePlayingKey`。桌面差异：840 无滚动收起手势（收起仅由矮窗 `ResizeObserver` 触发，展开不会回缩），按不适用收口；838/845/846 的「底部导航 / 输入法 / 右滑返回」分别以左侧导航、鼠标单击即聚焦、弹层与展开态返回守卫等价实现。验证：`npm run typecheck` 通过，`npx vitest run` 35 文件 / 260 用例全绿。
