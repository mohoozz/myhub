import { BrowserWindow, nativeTheme } from 'electron'
import { APP_NAME } from '@shared/constants'

let loadingWindow: BrowserWindow | null = null

function splashHtml(dark: boolean): string {
  const bg = dark ? '#0A0A0A' : '#FFFFFF'
  const fg = dark ? '#E5E7EB' : '#111827'
  const muted = dark ? '#9CA3AF' : '#6B7280'
  const track = dark ? '#1F2937' : '#E5E7EB'
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;" />
<style>
  html,body{height:100%;margin:0}
  body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;
    background:${bg};color:${fg};font-family:system-ui,-apple-system,"Segoe UI",sans-serif;
    user-select:none;-webkit-app-region:drag;overflow:hidden}
  .logo{width:56px;height:56px;border-radius:16px;background:#2563EB;color:#fff;
    display:grid;place-items:center;font-weight:700;font-size:26px;letter-spacing:-1px}
  .name{font-size:15px;font-weight:600;letter-spacing:.3px}
  .hint{font-size:11.5px;color:${muted}}
  .bar{width:168px;height:3px;border-radius:999px;background:${track};overflow:hidden}
  .bar i{display:block;width:42%;height:100%;border-radius:999px;background:#2563EB;
    animation:slide 1.1s ease-in-out infinite}
  @keyframes slide{0%{transform:translateX(-110%)}100%{transform:translateX(360%)}}
</style></head>
<body>
  <div class="logo">M</div>
  <div class="name">${APP_NAME}</div>
  <div class="bar"><i></i></div>
  <div class="hint">正在启动…</div>
</body></html>`
}

/** 轻量启动窗：主窗口 ready-to-show 之前显示，避免长白屏 */
export function createLoadingWindow(): BrowserWindow {
  const dark = nativeTheme.shouldUseDarkColors
  const win = new BrowserWindow({
    width: 380,
    height: 240,
    show: false,
    frame: false,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    backgroundColor: dark ? '#0A0A0A' : '#FFFFFF',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  })

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show()
  })
  win.on('closed', () => {
    if (loadingWindow === win) loadingWindow = null
  })
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(splashHtml(dark))}`)
  loadingWindow = win
  return win
}

export function closeLoadingWindow(): void {
  const win = loadingWindow
  loadingWindow = null
  if (win && !win.isDestroyed()) win.destroy()
}
