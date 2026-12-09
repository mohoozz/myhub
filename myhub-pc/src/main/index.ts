import { app } from 'electron'
import { registerAppScheme } from './app/protocol'
import { bootstrap } from './app/lifecycle'

// 自定义协议必须在 app ready 之前登记特权
registerAppScheme()

// 系统媒体会话（SMTC / Now Playing）：让 Media Session 能接管媒体键（PC-602）
app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService')

// 单实例锁在 bootstrap 内最先执行，避免两个进程同时打开 SQLite
void bootstrap().catch((error: unknown) => {
  console.error('[myhub] 启动失败', error)
  app.exit(1)
})
