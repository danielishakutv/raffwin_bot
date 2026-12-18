/**
 * The installable app (docs/WEB-APP-SPEC.md 5.2 and 8.5.2): service worker
 * registration with a "new version" prompt, the browser's install prompt, and
 * the one reload after a screen's code failed to download.
 *
 * The worker script itself is generated at build time by vite-plugin-pwa
 * (generateSW, see vite.config.ts). Registration is loaded after the first
 * paint, so it costs the landing page nothing.
 */
import { create } from 'zustand'

/** Chrome's install prompt event (not in the DOM typings) */
export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

interface PwaState {
  /** A new version is installed and waiting: show "A new version is ready" */
  needRefresh: boolean
  /** Activates the waiting version and reloads; null until the worker is registered */
  applyUpdate: (() => Promise<void>) | null
  /** The browser offered to install the app (Chrome, Edge, Samsung Internet) */
  installPrompt: BeforeInstallPromptEvent | null
  /** The app was installed during this visit */
  installed: boolean
}

export const usePwa = create<PwaState>(() => ({
  needRefresh: false,
  applyUpdate: null,
  installPrompt: null,
  installed: false,
}))

/** Look for a new version this often while the app stays open */
const UPDATE_CHECK_MS = 60 * 60 * 1000

/** Registers the service worker (production builds only). Never throws. */
export function registerServiceWorker(): void {
  if (import.meta.env.DEV || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  import('virtual:pwa-register')
    .then(({ registerSW }) => {
      const update = registerSW({
        immediate: true,
        onNeedRefresh() {
          usePwa.setState({ needRefresh: true })
        },
        onRegisteredSW(_url, registration) {
          if (!registration) return
          window.setInterval(() => {
            if (document.visibilityState !== 'visible' || !navigator.onLine) return
            registration.update().catch((error: unknown) => console.warn('[pwa] update check failed', error))
          }, UPDATE_CHECK_MS)
        },
        onRegisterError(error: unknown) {
          // The app works without it (no offline shell, no install); worth a note, not a message
          console.warn('[pwa] service worker registration failed', error)
        },
      })
      usePwa.setState({ applyUpdate: () => update(true) })
    })
    .catch((error: unknown) => console.warn('[pwa] could not load the service worker registration', error))
}

/**
 * The install prompt fires early, often before any screen wants it: keep it
 * for the "Install the app" card. Call once at start-up.
 */
export function captureInstallPrompt(): void {
  window.addEventListener('beforeinstallprompt', (event) => {
    // Our own card offers it, at a moment that makes sense, instead of the browser's mini bar
    event.preventDefault()
    usePwa.setState({ installPrompt: event as BeforeInstallPromptEvent })
  })
  window.addEventListener('appinstalled', () => {
    usePwa.setState({ installPrompt: null, installed: true })
  })
}

/* A screen's code failed to download --------------------------------------------- */

const RELOAD_KEY = 'raffwin.chunk_reload_at'
/** One automatic reload per this window; after that the screen offers a manual retry */
const RELOAD_WINDOW_MS = 60_000

/**
 * After a new release the old file names are gone, so an open page that asks
 * for a screen it has not loaded yet gets a 404. The page reloads once (which
 * fetches the new version); a second failure inside a minute is not a release
 * but a connection problem, and is reported instead of reloading again.
 * Returns true when a reload was started.
 */
export function reloadForNewVersion(): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? '0')
    if (Date.now() - last < RELOAD_WINDOW_MS) return false
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()))
  } catch (error) {
    // No session storage: we cannot tell a loop from a first try, so do not reload automatically
    console.warn('[pwa] cannot record the reload; not reloading automatically', error)
    return false
  }
  usePwa.setState({ needRefresh: true })
  window.setTimeout(() => window.location.reload(), 1200)
  return true
}
