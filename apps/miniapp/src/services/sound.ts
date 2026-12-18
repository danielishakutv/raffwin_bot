/**
 * The sound effects every screen calls (sound.play('pop')), as a small facade
 * over the synthesiser in soundEngine.ts, which loads on demand: when the
 * browser is idle after the first paint, or at the first tap, whichever comes
 * first. The landing and sign-in screens therefore never wait for it
 * (docs/WEB-APP-SPEC.md 8.5.2).
 *
 * Browsers only allow audio after a gesture, so nothing could sound before the
 * first tap anyway. A sound asked for while the engine is still loading plays
 * as soon as it arrives if that is within a moment, otherwise it is dropped
 * (a late "pop" is worse than none).
 */
import type { SoundName } from './soundEngine'

export type { SoundName }

type Engine = (typeof import('./soundEngine'))['sound']

/** A sound asked for this recently is still worth playing when the engine arrives */
const LATE_PLAY_MS = 250

let engine: Engine | null = null
let loading: Promise<Engine | null> | null = null
let pending: { name: SoundName; at: number } | null = null
let unlockedBeforeLoad = false

const state = { muted: false, musicEnabled: false }

function load(): Promise<Engine | null> {
  if (!loading) {
    loading = import('./soundEngine').then(
      (m) => {
        engine = m.sound
        engine.muted = state.muted
        engine.musicEnabled = state.musicEnabled
        if (unlockedBeforeLoad) engine.unlock()
        if (pending && Date.now() - pending.at <= LATE_PLAY_MS && !state.muted) engine.play(pending.name)
        pending = null
        return engine
      },
      (error: unknown) => {
        // A failed download (offline, or a new version replaced the file) must never break a button
        console.warn('[sound] the sound engine did not load; the app stays silent', error)
        loading = null
        return null
      },
    )
  }
  return loading
}

export const sound = {
  get muted(): boolean {
    return state.muted
  },
  set muted(value: boolean) {
    state.muted = value
    if (engine) engine.muted = value
  },
  get musicEnabled(): boolean {
    return state.musicEnabled
  },
  set musicEnabled(value: boolean) {
    state.musicEnabled = value
    if (engine) engine.musicEnabled = value
  },
  play(name: SoundName): void {
    if (state.muted) return
    if (engine) engine.play(name)
    else {
      pending = { name, at: Date.now() }
      void load()
    }
  },
  setMuted(muted: boolean): void {
    state.muted = muted
    engine?.setMuted(muted)
  },
  setMusicEnabled(enabled: boolean): void {
    state.musicEnabled = enabled
    if (engine) engine.setMusicEnabled(enabled)
    else if (enabled) void load()
  },
  /** Called on the first user gesture */
  unlock(): void {
    if (engine) engine.unlock()
    else {
      unlockedBeforeLoad = true
      void load()
    }
  },
}

/** Resume or create the audio on the first gesture, as mobile browsers require. Returns the remover. */
export function installAudioUnlock(): () => void {
  const handler = () => {
    sound.unlock()
    remove()
  }
  const events: (keyof DocumentEventMap)[] = ['pointerdown', 'touchend', 'keydown']
  const remove = () => events.forEach((e) => document.removeEventListener(e, handler))
  events.forEach((e) => document.addEventListener(e, handler, { passive: true }))
  return remove
}

/** Fetches the engine while the browser is idle, so the first tap usually finds it ready */
export function preloadSound(): void {
  const start = () => void load()
  const idle = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback
  if (idle) idle(start, { timeout: 4000 })
  else window.setTimeout(start, 1500)
}
