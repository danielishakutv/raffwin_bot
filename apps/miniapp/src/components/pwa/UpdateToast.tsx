import { RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { usePwa } from '@/services/pwa'

/**
 * "A new version is ready" with a Refresh button (registerType 'prompt'): the
 * new version waits until the player chooses, so nobody loses a half-filled
 * form to a surprise reload. Also shown for the moment before the automatic
 * reload after a screen failed to download.
 */
export function UpdateToast() {
  const needRefresh = usePwa((s) => s.needRefresh)
  const applyUpdate = usePwa((s) => s.applyUpdate)
  const [busy, setBusy] = useState(false)
  if (!needRefresh) return null

  const refresh = () => {
    if (busy) return
    setBusy(true)
    if (!applyUpdate) {
      window.location.reload()
      return
    }
    applyUpdate().catch((error: unknown) => {
      // The waiting worker could not take over: a plain reload still gets the new files from the network
      console.warn('[pwa] could not activate the new version; reloading', error)
      window.location.reload()
    })
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="toast-in fixed inset-x-0 z-[65] mx-auto flex w-[calc(100%-2rem)] max-w-[420px] items-center gap-3 rounded-2xl border border-grape-2/40 bg-ink-3/95 px-4 py-3 shadow-float"
      style={{ bottom: 'calc(var(--safe-bottom) + 16px)' }}
    >
      <span className="flex-1 text-[14px] font-semibold text-cloud">A new version is ready</span>
      <button
        type="button"
        onClick={refresh}
        disabled={busy}
        className="tap inline-flex items-center gap-1.5 rounded-field bg-brand px-4 font-display text-[14px] font-bold text-white disabled:opacity-60"
      >
        <RefreshCw size={16} aria-hidden className={busy ? 'animate-spin' : undefined} />
        Refresh
      </button>
    </div>
  )
}
