import { contextBridge, ipcRenderer, webUtils } from 'electron'
import {
  eventChannel,
  requestChannel,
  type IpcEventChannel,
  type IpcEventOf,
  type IpcOutcome,
  type IpcRequestChannel,
  type IpcRequestOf,
  type IpcResponseOf,
  type MyHubApi
} from '@shared/ipc'

function invoke<C extends IpcRequestChannel>(
  channel: C,
  payload?: IpcRequestOf<C>
): Promise<IpcOutcome<IpcResponseOf<C>>> {
  return ipcRenderer.invoke(requestChannel(channel), payload) as Promise<
    IpcOutcome<IpcResponseOf<C>>
  >
}

const api: MyHubApi = {
  app: {
    getInfo: () => invoke('app:getInfo'),
    closeWindow: () => invoke('app:closeWindow'),
    minimizeWindow: () => invoke('app:minimizeWindow'),
    minimizeToTray: () => invoke('app:minimizeToTray'),
    toggleMaximizeWindow: () => invoke('app:toggleMaximizeWindow'),
    windowState: () => invoke('app:windowState'),
    pathForFile: (file) =>
      webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]),
    pickDirectory: () => invoke('app:pickDirectory'),
    setStoragePaths: (patch) => invoke('app:setStoragePaths', patch),
    relaunch: () => invoke('app:relaunch'),
    revealPath: (path) => invoke('app:revealPath', { path }),
    openLogsDir: () => invoke('app:openLogsDir'),
    openDataDir: () => invoke('app:openDataDir'),
    cacheUsage: () => invoke('app:cacheUsage'),
    clearCache: (partition) => invoke('app:clearCache', { partition }),
    setThemePreference: (mode) => invoke('app:setThemePreference', { mode }),
    exportConfig: () => invoke('app:exportConfig'),
    importConfig: () => invoke('app:importConfig'),
    storageUsage: () => invoke('app:storageUsage'),
    licenses: () => invoke('app:licenses'),
    openLicense: (path) => invoke('app:openLicense', { path }),
    checkUpdates: () => invoke('app:checkUpdates'),
    downloadUpdate: () => invoke('app:downloadUpdate'),
    installUpdate: () => invoke('app:installUpdate'),
    takeOpenFiles: () => invoke('app:takeOpenFiles')
  },
  downloads: {
    list: () => invoke('downloads:list'),
    add: (connId, paths) => invoke('downloads:add', { connId, paths }),
    pause: (id) => invoke('downloads:pause', { id }),
    resume: (id) => invoke('downloads:resume', { id }),
    cancel: (id) => invoke('downloads:cancel', { id }),
    retry: (id) => invoke('downloads:retry', { id }),
    redownload: (id) => invoke('downloads:redownload', { id }),
    remove: (id) => invoke('downloads:remove', { id }),
    clearFinished: () => invoke('downloads:clearFinished'),
    reveal: (id) => invoke('downloads:reveal', { id }),
    open: (id) => invoke('downloads:open', { id })
  },
  logs: {
    tail: (limit) => invoke('logs:tail', limit === undefined ? {} : { limit }),
    clear: () => invoke('logs:clear'),
    exportFile: () => invoke('logs:export'),
    report: (report) => invoke('logs:report', report)
  },
  settings: {
    getAll: () => invoke('settings:getAll'),
    set: (key, value) => invoke('settings:set', { key, value })
  },
  security: {
    status: () => invoke('security:status'),
    setPin: (pin) => invoke('security:setPin', { pin }),
    disable: (pin) => invoke('security:disable', { pin }),
    verify: (pin) => invoke('security:verify', { pin }),
    verifyBiometric: () => invoke('security:verifyBiometric'),
    lock: () => invoke('security:lock')
  },
  connections: {
    list: () => invoke('connections:list'),
    save: (draft) => invoke('connections:save', draft),
    remove: (id) => invoke('connections:delete', { id }),
    setEnabled: (id, enabled) => invoke('connections:setEnabled', { id, enabled }),
    test: (id) => invoke('connections:test', { id })
  },
  files: {
    list: (connId, dir, refresh) => invoke('files:list', { connId, dir, refresh }),
    stat: (connId, path) => invoke('files:stat', { connId, path }),
    progress: (connId, dir) => invoke('files:progress', { connId, dir }),
    sortPreference: (connId, dir) => invoke('files:sortPreference', { connId, dir }),
    rememberSort: (connId, dir, preference) =>
      invoke('files:rememberSort', { connId, dir, preference }),
    rename: (connId, path, name) => invoke('files:rename', { connId, path, name }),
    mkdir: (connId, dir, name) => invoke('files:mkdir', { connId, dir, name }),
    move: (connId, sources, targetConnId, targetDir) =>
      invoke('files:move', { connId, sources, targetConnId, targetDir }),
    copy: (connId, sources, targetConnId, targetDir) =>
      invoke('files:copy', { connId, sources, targetConnId, targetDir }),
    remove: (connId, paths, permanent) => invoke('files:delete', { connId, paths, permanent }),
    trashList: (connId) => invoke('files:trashList', { connId }),
    restoreTrash: (connId, ids) => invoke('files:restoreTrash', { connId, ids }),
    purgeTrash: (connId, ids) => invoke('files:purgeTrash', { connId, ids }),
    emptyTrash: (connId) => invoke('files:emptyTrash', { connId }),
    autoCleanTrash: (connId) => invoke('files:autoCleanTrash', { connId }),
    pickUpload: (connId, dir) => invoke('files:pickUpload', { connId, dir }),
    upload: (connId, dir, localPaths) => invoke('files:upload', { connId, dir, localPaths }),
    download: (connId, paths, saveAs) => invoke('files:download', { connId, paths, saveAs }),
    cancelTransfer: (id) => invoke('files:cancelTransfer', { id }),
    cover: (connId, path, size, modTime) => invoke('files:cover', { connId, path, size, modTime }),
    textChunk: (connId, path, offset, length) =>
      invoke('files:textChunk', { connId, path, offset, length }),
    textSave: (connId, path, content, encoding) =>
      invoke('files:textSave', { connId, path, content, encoding }),
    readImage: (requestId, connId, path) => invoke('files:readImage', { requestId, connId, path }),
    cancelImage: (requestId) => invoke('files:cancelImage', { requestId }),
    copyImage: (dataUrl) => invoke('files:copyImage', { dataUrl }),
    saveImage: (dataUrl, defaultName) => invoke('files:saveImage', { dataUrl, defaultName })
  },
  htmlPreview: {
    open: (connId, path) => invoke('htmlPreview:open', { connId, path }),
    close: (id) => invoke('htmlPreview:close', { id })
  },
  novel: {
    open: (connId, path) => invoke('novel:open', { connId, path }),
    rebuild: (connId, path) => invoke('novel:rebuild', { connId, path }),
    chapter: (connId, path, index) => invoke('novel:chapter', { connId, path, index }),
    image: (connId, path, src) => invoke('novel:image', { connId, path, src }),
    progress: (report) => invoke('novel:progress', report)
  },
  comic: {
    open: (connId, path) => invoke('comic:open', { connId, path }),
    page: (connId, path, index) => invoke('comic:page', { connId, path, index }),
    thumb: (connId, path, index) => invoke('comic:thumb', { connId, path, index }),
    progress: (report) => invoke('comic:progress', report),
    next: (connId, path) => invoke('comic:next', { connId, path }),
    close: (connId, path) => invoke('comic:close', { connId, path })
  },
  player: {
    open: (request) => invoke('player:open', request),
    close: () => invoke('player:close'),
    seek: (time) => invoke('player:seek', { time }),
    report: (report) => invoke('player:report', report),
    progress: (progress) => invoke('player:progress', progress),
    setVolume: (volume) => invoke('player:setVolume', { volume }),
    setSpeed: (rate) => invoke('player:setSpeed', { rate }),
    setPaused: (paused) => invoke('player:setPaused', { paused }),
    setAudioTrack: (index) => invoke('player:setAudioTrack', { index }),
    setAudioOnly: (audioOnly) => invoke('player:setAudioOnly', { audioOnly }),
    readSubtitle: (trackId) => invoke('player:readSubtitle', { trackId }),
    loadSubtitle: (connId, path) => invoke('player:loadSubtitle', { connId, path }),
    loadSubtitleBytes: (name, bytes) => invoke('player:loadSubtitleBytes', { name, bytes }),
    fonts: () => invoke('player:fonts'),
    next: () => invoke('player:next'),
    cacheUsage: () => invoke('player:cacheUsage'),
    clearCache: () => invoke('player:clearCache'),
    enterFloat: () => invoke('player:enterFloat'),
    exitFloat: () => invoke('player:exitFloat'),
    fallback: (tier, at) =>
      invoke('player:fallback', { tier, ...(at === undefined ? {} : { at }) }),
    retrySource: () => invoke('player:retrySource'),
    screenshot: (defaultName) => invoke('player:screenshot', { defaultName }),
    setFullscreen: (fullscreen) => invoke('player:setFullscreen', { fullscreen }),
    overlayInteractive: (interactive) => invoke('player:overlayInteractive', { interactive })
  },
  favorites: {
    list: () => invoke('favorites:list'),
    toggle: (connId, path, mediaType, size, isDir, modTime) =>
      invoke('favorites:toggle', { connId, path, mediaType, size, isDir, modTime }),
    remove: (id) => invoke('favorites:remove', { id })
  },
  progress: {
    list: () => invoke('progress:list'),
    remove: (items) => invoke('progress:remove', { items }),
    restore: (rows) => invoke('progress:restore', { rows })
  },
  browser: {
    getState: () => invoke('browser:getState'),
    newTab: (options) => invoke('browser:newTab', options ?? {}),
    closeTab: (id) => invoke('browser:closeTab', { id }),
    activateTab: (id) => invoke('browser:activateTab', { id }),
    reorderTabs: (ids) => invoke('browser:reorderTabs', { ids }),
    reopenTab: () => invoke('browser:reopenTab'),
    navigate: (url, id) => invoke('browser:navigate', id ? { url, id } : { url }),
    back: (id) => invoke('browser:back', id ? { id } : {}),
    forward: (id) => invoke('browser:forward', id ? { id } : {}),
    reload: (id, bypassCache) =>
      invoke('browser:reload', { ...(id ? { id } : {}), ...(bypassCache ? { bypassCache } : {}) }),
    stop: (id) => invoke('browser:stop', id ? { id } : {}),
    setLayout: (rect, pageVisible, overlay) =>
      invoke('browser:setLayout', { rect, pageVisible, overlay }),
    beginAddressEdit: () => invoke('browser:beginAddressEdit'),
    endAddressEdit: () => invoke('browser:endAddressEdit'),
    capture: (ids) => invoke('browser:capture', { ids }),
    find: (text, forward, findNext) => invoke('browser:find', { text, forward, findNext }),
    stopFind: () => invoke('browser:stopFind'),
    zoom: (action) => invoke('browser:zoom', { action }),
    openExternal: (url) => invoke('browser:openExternal', url ? { url } : {}),
    showMenu: (x, y) => invoke('browser:showMenu', { x, y }),
    clearData: (kind) => invoke('browser:clearData', { kind }),
    bookmarks: (query) => invoke('browser:bookmarks', { query }),
    addBookmark: () => invoke('browser:addBookmark'),
    updateBookmark: (id, title, url) => invoke('browser:updateBookmark', { id, title, url }),
    removeBookmark: (id) => invoke('browser:removeBookmark', { id }),
    history: (query, limit) => invoke('browser:history', { query, limit }),
    deleteHistory: (ids) => invoke('browser:deleteHistory', { ids }),
    clearHistory: () => invoke('browser:clearHistory'),
    shortcuts: () => invoke('browser:shortcuts'),
    saveShortcut: (input) => invoke('browser:saveShortcut', input),
    removeShortcut: (id) => invoke('browser:removeShortcut', { id }),
    reorderShortcuts: (ids) => invoke('browser:reorderShortcuts', { ids }),
    downloads: () => invoke('browser:downloads'),
    downloadAction: (id, action) => invoke('browser:downloadAction', { id, action })
  },
  on<C extends IpcEventChannel>(
    channel: C,
    listener: (payload: IpcEventOf<C>) => void
  ): () => void {
    const name = eventChannel(channel)
    const wrapped = (_event: Electron.IpcRendererEvent, payload: IpcEventOf<C>): void =>
      listener(payload)
    ipcRenderer.on(name, wrapped)
    return () => ipcRenderer.removeListener(name, wrapped)
  },
  platform: {
    os: process.platform,
    isMac: process.platform === 'darwin',
    isWindows: process.platform === 'win32'
  }
}

if (process.contextIsolated) {
  contextBridge.exposeInMainWorld('myhub', api)
} else {
  // 兜底：仅在未启用 contextIsolation 的调试场景生效
  ;(globalThis as unknown as { myhub: MyHubApi }).myhub = api
}
