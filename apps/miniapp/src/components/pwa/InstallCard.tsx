import { Download, Share, SquarePlus } from 'lucide-react'
import { useState, useSyncExternalStore } from 'react'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Sheet } from '@/components/ui/Sheet'
import { cn } from '@/components/ui/cn'
import { toast } from '@/components/ui/toastStore'
import { isStandalone } from '@/services/platform'
import { usePwa } from '@/services/pwa'

/** iPhone or iPad in Safari itself (other iOS browsers cannot add to the home screen the same way) */
function isIosSafari(): boolean {
  const ua = navigator.userAgent
  const iOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const otherBrowser = /CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(ua)
  return iOS && /Safari\//.test(ua) && !otherBrowser
}

function subscribeDisplayMode(onChange: () => void): () => void {
  const query = window.matchMedia?.('(display-mode: standalone)')
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}

/**
 * "Install the app" (docs/WEB-APP-SPEC.md 5.2), for the Profile screen. Uses
 * the browser's install prompt where there is one; on iOS Safari it explains
 * the two steps (Share, then Add to Home Screen). Renders nothing once the app
 * runs installed, or where neither way exists.
 */
export function InstallCard({ className }: { className?: string }) {
  const installPrompt = usePwa((s) => s.installPrompt)
  const installed = usePwa((s) => s.installed)
  const standalone = useSyncExternalStore(subscribeDisplayMode, isStandalone, () => false)
  const [iosHelp, setIosHelp] = useState(false)
  const [busy, setBusy] = useState(false)
  const ios = !installPrompt && isIosSafari()

  if (standalone || installed || (!installPrompt && !ios)) return null

  const install = async () => {
    if (ios) {
      setIosHelp(true)
      return
    }
    if (!installPrompt || busy) return
    setBusy(true)
    try {
      await installPrompt.prompt()
      const { outcome } = await installPrompt.userChoice
      // The event can be used once; the browser fires a new one if it will offer again
      usePwa.setState({ installPrompt: null })
      if (outcome === 'accepted') toast.success('Raffle Win is on your home screen.')
    } catch (error) {
      console.warn('[install] the install prompt failed', error)
      toast.error('Your browser did not open the install window. Use its menu: Install app, or Add to Home screen.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <section className={cn('surface flex items-center gap-3 rounded-card p-4', className)}>
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-field bg-brand text-white" aria-hidden>
          <Download size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-bold text-cloud">Install the app</h2>
          <p className="text-[13px] text-mist">Open Raffle Win from your home screen, full screen, in one tap.</p>
        </div>
        <BouncyButton size="sm" variant="secondary" loading={busy} onClick={() => void install()}>
          Install
        </BouncyButton>
      </section>
      <Sheet open={iosHelp} onClose={() => setIosHelp(false)} title="Add Raffle Win to your home screen">
        <ol className="flex flex-col gap-4 pb-2 text-[15px] text-cloud">
          <li className="flex items-start gap-3">
            <Share size={20} aria-hidden className="mt-0.5 shrink-0 text-electric-2" />
            <span>
              <strong>1.</strong> Tap the Share button in Safari's toolbar.
            </span>
          </li>
          <li className="flex items-start gap-3">
            <SquarePlus size={20} aria-hidden className="mt-0.5 shrink-0 text-electric-2" />
            <span>
              <strong>2.</strong> Scroll down and tap Add to Home Screen, then Add.
            </span>
          </li>
        </ol>
        <BouncyButton block className="mt-4" onClick={() => setIosHelp(false)}>
          Got it
        </BouncyButton>
      </Sheet>
    </>
  )
}
