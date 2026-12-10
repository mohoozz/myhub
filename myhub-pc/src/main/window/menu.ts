import {
  app,
  dialog,
  Menu,
  shell,
  type BrowserWindow,
  type MenuItemConstructorOptions
} from 'electron'
import { APP_NAME } from '@shared/constants'
import { broadcast } from '../ipc/events'

const isMac = process.platform === 'darwin'

function navigate(page: string): void {
  broadcast('evt:navigate', { page })
}

/** 应用菜单：导航项带 Ctrl/Cmd+1..5，与渲染层快捷键表一致（§1.3） */
export function buildApplicationMenu(win: BrowserWindow): void {
  const template: MenuItemConstructorOptions[] = []

  if (isMac) {
    template.push({
      label: APP_NAME,
      submenu: [
        { role: 'about', label: `关于 ${APP_NAME}` },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${APP_NAME}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出 ${APP_NAME}` }
      ]
    })
  }

  template.push(
    {
      label: '文件',
      submenu: [
        {
          label: '打开数据目录',
          click: () => {
            broadcast('evt:navigate', { page: 'settings', payload: { section: 'about' } })
          }
        },
        { type: 'separator' },
        isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '前往',
      submenu: [
        { label: '阅读', accelerator: 'CmdOrCtrl+1', click: () => navigate('reading') },
        { label: '收藏', accelerator: 'CmdOrCtrl+2', click: () => navigate('favorites') },
        { label: '浏览', accelerator: 'CmdOrCtrl+3', click: () => navigate('browse') },
        { label: '浏览器', accelerator: 'CmdOrCtrl+4', click: () => navigate('browser') },
        { label: '设置', accelerator: 'CmdOrCtrl+5', click: () => navigate('settings') }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载界面' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        {
          label: '全屏',
          accelerator: isMac ? 'Ctrl+Cmd+F' : 'F11',
          click: () => win.setFullScreen(!win.isFullScreen())
        }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        ...(isMac ? [{ role: 'zoom', label: '缩放' } as MenuItemConstructorOptions] : []),
        { role: 'close', label: '关闭' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '快捷键速查',
          accelerator: 'F1',
          click: () =>
            broadcast('evt:navigate', { page: 'settings', payload: { section: 'shortcuts' } })
        },
        {
          label: '打开日志目录',
          click: () => {
            broadcast('evt:navigate', { page: 'settings', payload: { section: 'diagnostics' } })
          }
        },
        { type: 'separator' },
        {
          label: '项目主页',
          click: () => void shell.openExternal('https://github.com/')
        },
        {
          label: `关于 ${APP_NAME}`,
          click: () => {
            void dialog.showMessageBox(win, {
              type: 'info',
              title: `关于 ${APP_NAME}`,
              message: `${APP_NAME} ${app.getVersion()}`,
              detail: `Electron ${process.versions.electron}\nChromium ${process.versions.chrome}\nNode ${process.versions.node}`,
              buttons: ['好']
            })
          }
        }
      ]
    }
  )

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
