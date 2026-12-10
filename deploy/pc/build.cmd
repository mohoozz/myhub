@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem 双击即可打包；参数会原样传给 ps1，例如：
rem   build.cmd -Version 1.0.1
rem   build.cmd -Clean
rem   build.cmd -SkipDeps -SkipChecks

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build.ps1" %*
echo.
pause >nul
