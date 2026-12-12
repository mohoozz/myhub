<#
.SYNOPSIS
  把 myhub-pc 打成「解压即用」的 Windows 绿色包（免安装、无需本机 Node / 运行库）。

.DESCRIPTION
  产物默认落在 deploy\dist\MyHub-<版本>-win-x64.zip，解压后只有一层同名文件夹：
    MyHub.exe                 双击即启动
    *.dll / locales / ...     Electron 运行库
    resources\                应用代码（app.asar）与随包资源
    使用说明.txt               给使用者的最短上手说明

  包内已包含：
    - ffmpeg.exe / ffprobe.exe（resources\bin\win32-x64，播放与探测依赖）
    - Chromium / Electron / npm 依赖 / ffmpeg 的许可全文（关于页可打开）

  数据位置与解压目录无关（跟随系统用户目录）：
    %APPDATA%\myhub               数据库 / 设置 / 日志 / 每日备份
    %LOCALAPPDATA%\MyHub\Cache    缩略图 / 分片等缓存（可随时删除）

  不发安装包、不做代码签名：首次运行 SmartScreen 会提示「未知发布者」，
  点「更多信息」→「仍要运行」即可，属未签名程序正常提示。

.PARAMETER Version
  版本号，默认读 myhub-pc\package.json 的 version。

.PARAMETER OutDir
  压缩包输出目录，默认 deploy\dist。

.PARAMETER Clean
  先把 myhub-pc\node_modules 整个删掉再 npm ci 重装（换机器 / 依赖异常时用）。

.PARAMETER SkipDeps
  跳过依赖与二进制检查（确认 node_modules、Electron、ffmpeg 都就绪时用）。

.PARAMETER SkipChecks
  跳过打包前的类型检查（只改文案 / 想快出包时用）。

.PARAMETER KeepBuild
  保留 deploy\build\pc 下的暂存目录，方便排查。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File deploy\pc\build.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File deploy\pc\build.ps1 -Version 1.0.1 -Clean
#>
param(
    [string]$Version = "",
    [string]$OutDir = "",
    [switch]$Clean,
    [switch]$SkipDeps,
    [switch]$SkipChecks,
    [switch]$KeepBuild
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# 统一 UTF-8 输出：cmd 默认代码页（GBK）会把中文日志写花
try {
    $null = & "$env:SystemRoot\System32\chcp.com" 65001
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
}
catch { }

function Step([string]$text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Ok([string]$text)   { Write-Host "    $text" -ForegroundColor Green }
function Warn([string]$text) { Write-Host "    $text" -ForegroundColor Yellow }

function Assert-Exit([string]$what) {
    if ($LASTEXITCODE -ne 0) { throw "$what 失败（退出码 $LASTEXITCODE），见上方日志" }
}

function Invoke-InProject {
    param([string]$ProjectDir, [scriptblock]$Action)
    Push-Location -LiteralPath $ProjectDir
    try { & $Action } finally { Pop-Location }
}

function New-ZipFromDir {
    param([string]$SourceDir, [string]$ZipPath)

    $parent = Split-Path -Parent $SourceDir
    $leaf = Split-Path -Leaf $SourceDir
    $zipFull = [IO.Path]::GetFullPath($ZipPath)
    if (Test-Path -LiteralPath $zipFull) { Remove-Item -LiteralPath $zipFull -Force }

    # Windows 10 1803+ 自带 libarchive 版 tar，可直接产出 zip：
    # 比 Compress-Archive 快一个数量级，且不受 2GB 限制
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (Test-Path -LiteralPath $tar) {
        Push-Location -LiteralPath $parent
        try {
            & $tar -a -c -f $zipFull $leaf
            Assert-Exit 'tar 压缩'
        }
        finally { Pop-Location }
        if (Test-Path -LiteralPath $zipFull) { return }
    }

    # 兜底：老系统没有 tar 时用 Compress-Archive（慢，但一定能用）
    Warn '未找到系统 tar，改用 Compress-Archive（较慢）'
    Compress-Archive -Path $SourceDir -DestinationPath $zipFull -CompressionLevel Optimal -Force
}

# ---------------- 路径与参数 ----------------

$deploy  = Split-Path -Parent $PSScriptRoot        # myhub\deploy
$repo    = Split-Path -Parent $deploy              # myhub
$project = Join-Path $repo "myhub-pc"
$pkgFile = Join-Path $project "package.json"

if (-not (Test-Path -LiteralPath $pkgFile)) {
    throw "找不到 $pkgFile。脚本要放在 myhub\deploy\pc\ 目录里运行。"
}

$pkg = Get-Content -LiteralPath $pkgFile -Raw -Encoding UTF8 | ConvertFrom-Json
$pkgVersion = [string]$pkg.version
if (-not $pkgVersion) { $pkgVersion = "0.0.0" }
if (-not $Version) {
    $Version = $pkgVersion
}
elseif ($Version -ne $pkgVersion) {
    Warn "压缩包版本 $Version 与 package.json $pkgVersion 不一致：只影响文件名与说明，应用内版本仍取 package.json"
}

$stageName = "MyHub-$Version-win-x64"
$buildRoot = Join-Path $deploy "build\pc"
$stage     = Join-Path $buildRoot $stageName
if ($OutDir) { $dist = $OutDir } else { $dist = Join-Path $deploy "dist" }
$zipPath   = Join-Path $dist "$stageName.zip"
$unpacked  = Join-Path $project "release\win-unpacked"

foreach ($dir in @($buildRoot, $dist)) {
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
}

# 只允许清理自己算出来的 stage 目录，避免误删
$stageFull = [IO.Path]::GetFullPath($stage)
$buildFull = [IO.Path]::GetFullPath($buildRoot)
if (-not $stageFull.StartsWith($buildFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "内部错误：暂存目录不在 $buildRoot 下（$stageFull）"
}
if (Test-Path -LiteralPath $stageFull) { Remove-Item -LiteralPath $stageFull -Recurse -Force }

Write-Host "打包 MyHub $Version（Windows x64 绿色包）" -ForegroundColor Cyan
Write-Host "工程目录：$project"
Write-Host "输出目录：$dist"

# ---------------- 1. 环境检查 ----------------

Step "检查构建环境"
$minNode = [version]"22.12.0"

function Get-NodeVer([string]$exe) {
    try { return [version]((& $exe -v 2>$null).TrimStart('v')) } catch { return $null }
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$nodeOk = $false
if ($nodeCmd) {
    $v = Get-NodeVer $nodeCmd.Source
    if ($v -and $v -ge $minNode) { $nodeOk = $true }
}

# 系统 Node 缺失或版本过低时，回退到工程内便携版：deploy\.cache\tools\node-v22.*-win-x64
if (-not $nodeOk) {
    $toolsDir = Join-Path $deploy ".cache\tools"
    if (Test-Path -LiteralPath $toolsDir) {
        $portable = Get-ChildItem -LiteralPath $toolsDir -Directory -Filter "node-v*" -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending |
            ForEach-Object { Join-Path $_.FullName "node.exe" } |
            Where-Object { Test-Path -LiteralPath $_ } |
            Where-Object { $v = Get-NodeVer $_; $v -and $v -ge $minNode } |
            Select-Object -First 1
        if ($portable) {
            $env:Path = "$(Split-Path -Parent $portable);$env:Path"
            $nodeOk = $true
            Warn "使用工程内便携版 Node：$portable"
        }
    }
}

if (-not $nodeOk) {
    if ($nodeCmd) {
        $cur = (& node -v).TrimStart('v')
        throw "Node.js 版本过低（当前 $cur），Electron 45 需要 22.12.0 及以上。可安装新版，或把便携版解压到 $toolsDir\node-v22.x-win-x64\"
    }
    throw "找不到 node。请先安装 Node.js 22.12 或更高版本：https://nodejs.org/"
}
$nodeVersion = (& node -v).TrimStart('v')
Ok "Node.js $nodeVersion"
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw "找不到 npm" }

$running = Get-Process -Name "MyHub" -ErrorAction SilentlyContinue
if ($running) {
    throw "检测到 MyHub.exe 正在运行（PID $($running.Id -join ', ')），请先退出应用再打包（否则文件会被占用）"
}

# ---------------- 2. 依赖与随包二进制 ----------------

$nodeModules = Join-Path $project "node_modules"
$electronExe = Join-Path $project "node_modules\electron\dist\electron.exe"
$ffmpegExe   = Join-Path $project "resources\bin\win32-x64\ffmpeg.exe"

if ($SkipDeps) {
    Step "跳过依赖检查（-SkipDeps）"
} else {
    if ($Clean -and (Test-Path -LiteralPath $nodeModules)) {
        Step "清理 node_modules（-Clean）"
        $nmFull = [IO.Path]::GetFullPath($nodeModules)
        $projFull = [IO.Path]::GetFullPath($project)
        if (-not $nmFull.StartsWith((Join-Path $projFull ""), [StringComparison]::OrdinalIgnoreCase)) {
            throw "内部错误：node_modules 不在工程目录下（$nmFull）"
        }
        Remove-Item -LiteralPath $nmFull -Recurse -Force
        Ok "已删除 node_modules"
    }

    if (-not (Test-Path -LiteralPath $nodeModules)) {
        Step "安装依赖（npm ci，首次会下载 Electron，约 1~3 分钟）"
        Invoke-InProject $project { & npm.cmd ci --no-audit --no-fund; Assert-Exit "npm ci" }
        Ok "依赖安装完成"
    } else {
        Ok "复用已有 node_modules（需要干净重装时加 -Clean）"
    }

    # Electron 的二进制由 postinstall 解压；被跳过 / 中断时主进程会报「Electron uninstall」
    if (-not (Test-Path -LiteralPath $electronExe)) {
        Step "补齐 Electron 运行时（node_modules\electron\dist）"
        Invoke-InProject $project { & node "node_modules\electron\install.js"; Assert-Exit "Electron 安装" }
        if (-not (Test-Path -LiteralPath $electronExe)) { throw "Electron 运行时仍缺失：$electronExe" }
        Ok "Electron 运行时已就绪"
    }

    if (-not (Test-Path -LiteralPath $ffmpegExe)) {
        Step "下载随包二进制（ffmpeg / ffprobe）"
        Invoke-InProject $project { & npm.cmd run binaries; Assert-Exit "npm run binaries" }
    } else {
        Ok "ffmpeg / ffprobe 已就绪"
    }
}

# ---------------- 3. 检查与构建 ----------------

if (-not $SkipChecks) {
    Step "类型检查"
    Invoke-InProject $project { & npm.cmd run typecheck; Assert-Exit "npm run typecheck" }
    Ok "类型检查通过"
}

Step "构建前端与主进程（electron-vite build）"
Invoke-InProject $project { & npm.cmd run build; Assert-Exit "npm run build" }
Ok "构建完成"

Step "生成随包许可文件（resources\licenses）"
Invoke-InProject $project { & npm.cmd run licenses:build; Assert-Exit "npm run licenses:build" }
Ok "许可文件就绪"

Step "打包 Electron 免安装目录（electron-builder --dir）"
$builder = Join-Path $project "node_modules\.bin\electron-builder.cmd"
if (-not (Test-Path -LiteralPath $builder)) { throw "找不到 electron-builder，请先安装依赖（去掉 -SkipDeps）" }
Invoke-InProject $project { & $builder --win --x64 --dir; Assert-Exit "electron-builder" }
Ok "免安装目录已生成：$unpacked"

# ---------------- 4. 产物自检 ----------------

Step "校验产物完整性"
$required = @(
    "MyHub.exe",
    "resources\app.asar",
    "resources\app.asar.unpacked\node_modules\better-sqlite3",
    "resources\resources\bin\win32-x64\ffmpeg.exe",
    "resources\resources\bin\win32-x64\ffprobe.exe",
    "resources\resources\licenses\NPM-LICENSES.txt"
)
foreach ($rel in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $unpacked $rel))) {
        throw "产物缺少 $rel，请检查 electron-builder.yml 的 extraResources / asarUnpack 配置"
    }
}
Ok "关键文件齐全"

# ---------------- 5. 组装暂存目录 ----------------

Step "组装发布目录"
New-Item -ItemType Directory -Force -Path $stageFull | Out-Null
Copy-Item -Path (Join-Path $unpacked "*") -Destination $stageFull -Recurse -Force
Ok "已复制 $( '{0:N1}' -f ((Get-ChildItem -LiteralPath $stageFull -Recurse -File | Measure-Object -Property Length -Sum).Sum / 1MB) ) MB"

$readme = @"
MyHub $Version 桌面版（Windows 10/11 64 位，免安装）

一、怎么启动
  1. 把整个文件夹解压到任意可写目录（不要放 C:\Program Files，尽量避免中文或空格路径）
  2. 双击 MyHub.exe
  3. 首次启动 Windows 可能提示「Windows 已保护你的电脑」：
     点「更多信息」→「仍要运行」。这是未做代码签名程序的正常提示。

二、数据放在哪（与解压目录无关）
  %APPDATA%\myhub              数据库、设置、日志、每日备份
  %LOCALAPPDATA%\MyHub\Cache   缩略图 / 播放分片等缓存，可随时删除，会自动重建
  离线下载默认存到系统下载目录，可在「设置 → 离线下载」里修改。

三、卸载
  直接删除本文件夹即可。需要一并清除个人数据时，再手动删除上面两个目录。

四、注意事项
  - 仅支持 64 位 Windows 10 及以上；不需要安装 Node.js、Python 或额外运行库。
  - 不要删除或移动本目录下的 resources 文件夹，ffmpeg / ffprobe 与许可文件都在里面。
  - 若杀毒软件报毒：未签名 Electron 程序的常见误报，可加入信任列表。
  - 程序不做自动更新安装，新版本直接覆盖本目录即可，数据在用户目录不受影响。

版本：$Version
构建时间：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
"@
$readmePath = Join-Path $stageFull "使用说明.txt"
$readme = $readme -replace "`r?`n", "`r`n"   # 记事本老版本只认 CRLF，统一换行
Set-Content -LiteralPath $readmePath -Value $readme -Encoding UTF8
Ok "已写入 使用说明.txt"

# ---------------- 6. 压缩 ----------------

Step "压缩（体积较大，请耐心等待）"
New-ZipFromDir -SourceDir $stageFull -ZipPath $zipPath
$zipItem = Get-Item -LiteralPath $zipPath
$sizeMb = [math]::Round($zipItem.Length / 1MB, 1)
$hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash

if (-not $KeepBuild) {
    try { Remove-Item -LiteralPath $stageFull -Recurse -Force -ErrorAction Stop }
    catch { Warn "暂存目录清理失败（产物已生成）：$($_.Exception.Message)" }
}

Write-Host ""
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "打包完成：$zipPath（$sizeMb MB）" -ForegroundColor Green
Write-Host "SHA256：$hash"
Write-Host ""
Write-Host "拿到压缩包的人只需："
Write-Host "  1. 解压到任意目录（不要放 C:\Program Files）"
Write-Host "  2. 双击 MyHub.exe 即可使用（首次运行 SmartScreen 选「仍要运行」）"
Write-Host ""
Write-Host "数据目录：%APPDATA%\myhub / 缓存：%LOCALAPPDATA%\MyHub\Cache"
if ($KeepBuild) {
    Write-Host "暂存目录保留在：$stageFull"
} else {
    Write-Host "暂存目录已清理（加 -KeepBuild 可保留）"
}
