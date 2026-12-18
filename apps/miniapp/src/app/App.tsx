import { lazy, Suspense, useEffect } from 'react'
import { BrowserRouter } from 'react-router-dom'
import { OfflineBanner } from '@/components/layout/OfflineBanner'
import { UpdateToast } from '@/components/pwa/UpdateToast'
import { Orbs } from '@/components/ui/Orbs'
import { StagingBadge } from '@/components/ui/StagingBadge'
import { Toaster } from '@/components/ui/Toast'
import { useLiveSync } from '@/hooks/useLiveSync'
import { useRateLifecycle } from '@/hooks/useRateLifecycle'
import { captureInstallPrompt, registerServiceWorker } from '@/services/pwa'
import { installAudioUnlock, preloadSound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'
import { opensAdmin } from './adminRoute'
import { AppRoutes } from './router'

// The admin (its own sign-in, no player boot); players never download it
const BrowserAdmin = lazy(() => import('@/features/admin/BrowserAdmin').then((m) => ({ default: m.BrowserAdmin })))

/** Decided once per page load: the admin host, or /admin on the player host (spec 8.5.1) */
const adminMode = opensAdmin()

/** The loops that keep a signed-in player's screens current; they idle while signed out */
function LiveLoops() {
  // Counts, balance, raffle states and the inbox count stay current without a refresh
  useLiveSync()
  // The hourly Raff rate (Home and Wallet); GET /v1/rate needs a signed-in player
  const signedIn = useAppStore((s) => s.booted && s.profile !== null)
  useRateLifecycle(signedIn)
  useEffect(() => {
    // The sounds belong to the signed-in app: fetch them while the browser is idle
    if (signedIn) preloadSound()
  }, [signedIn])
  return null
}

function PlayerApp() {
  const boot = useAppStore((s) => s.boot)

  useEffect(() => {
    captureInstallPrompt()
    registerServiceWorker()
    return installAudioUnlock()
  }, [])

  useEffect(() => {
    void boot()
  }, [boot])

  return (
    <BrowserRouter>
      <Orbs />
      <StagingBadge />
      <OfflineBanner />
      <Toaster />
      <UpdateToast />
      <LiveLoops />
      <AppRoutes />
    </BrowserRouter>
  )
}

/**
 * Root: the admin or the player app. The player app is a BrowserRouter; old
 * #/path links, one-time #t= tokens and Telegram's #tgWebAppData were already
 * taken off the address in main.tsx (services/launch.ts), before this renders.
 */
export function App() {
  if (adminMode) {
    return (
      <Suspense fallback={<div className="fixed inset-0 z-40 bg-neutral-50" role="status" aria-label="Loading the admin" />}>
        <BrowserAdmin />
      </Suspense>
    )
  }
  return <PlayerApp />
}
