import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './theme/tokens.css'
import './styles/app.css'
import { App } from './App'
import { PlayerOverlay } from './components/player/PlayerOverlay'
import { Toasts } from './components/Toasts'
import { installPressFeedback } from './lib/press-feedback'
import { installPointerBlur } from './lib/pointer-blur'
import { installRendererErrorReporting } from './lib/report-errors'

installRendererErrorReporting()
installPressFeedback()
installPointerBlur()

const container = document.getElementById('root')
if (!container) throw new Error('缺少 #root 容器')

// Tier C 的透明控制窗复用同一渲染包，用 hash 区分入口
const overlay = window.location.hash === '#overlay'

createRoot(container).render(
  <StrictMode>
    {overlay ? (
      <>
        <PlayerOverlay />
        <Toasts />
      </>
    ) : (
      <App />
    )}
  </StrictMode>
)
