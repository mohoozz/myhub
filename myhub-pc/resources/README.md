# resources

打包时整目录复制到安装包内（`electron-builder.yml` → `extraResources`），**不进 asar**。

## 二进制布局

```
resources/bin/<platform>-<arch>/
  ffmpeg(.exe)
  ffprobe(.exe)
  mpv(.exe)        # Windows；macOS 为 mpv.app 时由代码自行定位
```

`<platform>-<arch>` 取值示例：`win32-x64`、`darwin-x64`、`darwin-arm64`。
ffmpeg/ffprobe 由 `npm run binaries` 按 `scripts/binaries.manifest.json` 下载、校验 SHA256 后写入；
`resources/bin/` 已在 `.gitignore` 中，不随仓库分发。

mpv 不在默认清单内（官方预编译 CLI 为 GPLv3 构建，不能随 MIT 应用分发）：需要 Tier C 时，
把自备的 LGPL mpv 放到同目录、装到 PATH，或用 `MYHUB_MPV_PATH` 指定路径。播放器每次打开都会
重新探测二进制，放好后无需重启应用。

## 许可产物

```
resources/licenses/
  LICENSES.chromium.html   # Electron / Chromium 全文（「关于」页可直接打开）
  LICENSE.electron.txt
  NPM-LICENSES.txt         # npm 依赖许可全文合并
  FFMPEG-MPV-NOTICE.md     # LGPL 说明与可替换路径
```

由 `npm run licenses:build`（`scripts/build-licenses.mjs`）生成，`npm run package` 前会自动执行；
目录已在 `.gitignore` 中，不随仓库分发。

## 许可红线

- ffmpeg / ffprobe / mpv 必须使用 **LGPL 构建**，禁止 `--enable-gpl` / `--enable-nonfree`。
- 发布前运行 `npm run licenses`：会执行 `ffmpeg -version` 断言无 GPL，并校验 npm 依赖许可证白名单。
- 替换二进制：把同平台的 LGPL 构建放入上述目录覆盖同名文件即可，无需重新编译应用；
  替换后重新运行 `npm run licenses` 与 `npm run package`。
