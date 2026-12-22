/**
 * 播放器快捷键→store 动作的统一映射（PlayerLayer 与 Tier C 控制窗共用）。
 * 只消费 `player` 上下文按键，全局导航键仍由 App 处理。
 */
import { useShortcutContext } from '../../lib/use-shortcuts'
import { api } from '../../lib/api'
import { useApp } from '../../store/app-store'
import { usePlayer } from '../../store/player-store'

export function usePlayerShortcuts(enabled: boolean): void {
  const settings = useApp((state) => state.settings)
  const setSetting = useApp((state) => state.setSetting)

  useShortcutContext(
    'player',
    (def, event) => {
      const state = usePlayer.getState()
      const volumeStep = settings['player.volumeStep'] || 0.05
      const adjustBrightness = (delta: number): void => {
        const raw = settings['reader.brightness']
        const current = raw < 0 ? 0.5 : raw
        const next = Math.max(0.15, Math.min(1, Math.round((current + delta) * 100) / 100))
        void setSetting('reader.brightness', next)
        state.showFeedback(undefined, `${Math.round(next * 100)}%`, '亮度')
      }
      switch (def.id) {
        case 'player.playPause':
        case 'player.playPause.alt':
          state.togglePlay()
          return true
        case 'player.seekBack':
          state.seekBy(-settings['player.seekStepSeconds'], event.repeat)
          return true
        case 'player.seekForward':
          state.seekBy(settings['player.seekStepSeconds'], event.repeat)
          return true
        case 'player.seekBackFine':
          state.seekBy(-5, event.repeat)
          return true
        case 'player.seekForwardFine':
          state.seekBy(5, event.repeat)
          return true
        case 'player.volumeUp':
          state.adjustVolume(volumeStep)
          return true
        case 'player.volumeDown':
          state.adjustVolume(-volumeStep)
          return true
        case 'player.brightnessUp':
          adjustBrightness(0.1)
          return true
        case 'player.brightnessDown':
          adjustBrightness(-0.1)
          return true
        case 'player.mute':
          state.toggleMute()
          return true
        case 'player.speedUp':
          state.adjustRate(1)
          return true
        case 'player.speedDown':
          state.adjustRate(-1)
          return true
        case 'player.fullscreen':
          state.toggleFullscreen()
          return true
        case 'player.mini':
          state.setMode(state.mode === 'mini' ? 'full' : 'mini')
          return true
        case 'player.float':
          void state.toggleFloat()
          return true
        case 'player.subtitle':
          state.cycleSubtitle()
          return true
        case 'player.audioTrack':
          void state.cycleAudio()
          return true
        case 'player.lock':
          state.toggleLock()
          return true
        case 'player.exit':
          if (state.fullscreen) {
            state.setFullscreenState(false)
            return true
          }
          if (state.mode === 'mini') {
            // 浏览页 mini 播放时 Esc 不再切回整窗播放：隐藏到托盘，后台继续播放
            const app = useApp.getState()
            if (app.page !== 'browse' || app.viewer || document.querySelector('.ctxmenu')) {
              return false
            }
            void api.app.minimizeToTray()
            return true
          }
          void state.close()
          return true
        default:
          return false
      }
    },
    enabled
  )
}
