// First, before any other module reads the address: old #/ links become paths, #t= and #tgWebAppData leave the bar
import { prepareLaunchUrl } from './services/launch'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/fonts.css'
import './styles/globals.css'
import { App } from './app/App'
import { markLiteMotion } from './services/perf'

prepareLaunchUrl()
markLiteMotion()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
