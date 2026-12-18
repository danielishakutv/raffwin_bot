import { Suspense, useEffect } from 'react'
import { BrowserRouter } from 'react-router-dom'
import { OfflineBanner } from '@/components/layout/OfflineBanner'
import { UpdateToast } from '@/components/pwa/UpdateToast'
import { ErrorBoundary } from '@/components/ui/ErrorBoundary'
import { Orbs } from '@/components/ui/Orbs'
import { StagingBadge } from '@/components/ui/StagingBadge'
import { Toaster } from '@/components/ui/Toast'
import { useLiveSync } from '@/hooks/useLiveSync'
import { useRateLifecycle } from '@/hooks/useRateLifecycle'
import { captureInstallPrompt, registerServiceWorker } from '@/services/pwa'
import { installAudioUnlock, preloadSound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'
import { adminForwardUrl, opensAdmin } from './adminRoute'
import { lazyPage } from './lazyPage'
import { AppRoutes } from './router'

// The admin (its own sign-in, no player boot); players never download it. lazyPage: a failed
// download (a new release renamed the file) shows "A new version is ready" instead of throwing.
const BrowserAdmin = lazyPage(() => import('@/features/admin/BrowserAdmin').then((m) => m.BrowserAdmin))
// Only a page opened from Telegram with no session here needs it
const TelegramOfferScreen = lazyPage(() => import('@/features/auth/TelegramOfferScreen').then((m) => m.TelegramOfferScreen))

/** Decided once per page load: the admin host, or /admin on the player host (spec 8.5.1) */
const adminMode = opensAdmin()
/**
 * /admin on the player host when the build names an admin host: leave at once,
 * before the admin bundle downloads (it would only redirect), keeping a reset
 * link's page and token.
 */
const forwardTo = adminMode ? adminForwardUrl() : null

if (adminMode && !forwardTo) {
  // The admin is a light UI: native controls (checkboxes above all) must not be drawn in their dark style,
  // where an unticked box looks filled. index.html and globals.css say dark for the player app.
  document.documentElement.style.colorScheme = 'light'
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', 'light')
}

/** Leaves for the admin host; renders a blank page for the instant that takes */
function ForwardToAdmin({ to }: { to: string }) {
  useEffect(() => {
    window.location.replace(to)
  }, [to])
  return <div className="fixed inset-0 z-40 bg-neutral-50" role="status" aria-label="Opening the admin" />
}

/** "Continue as <name>?" over any page, while the page was opened from Telegram and nobody is signed in here */
function TelegramOfferGate() {
  const show = useAppStore((s) => s.auth === 'signed_out' && s.telegramOffer !== null)
  if (!show) return null
  return (
    <Suspense fallback={null}>
      <TelegramOfferScreen />
    </Suspense>
  )
}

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
      <TelegramOfferGate />
    </BrowserRouter>
  )
}

/**
 * Root: the admin or the player app. The player app is a BrowserRouter; old
 * #/path links, one-time #t= tokens and Telegram's #tgWebAppData were already
 * taken off the address in main.tsx (services/launch.ts), before this renders.
 */
export function App() {
  if (forwardTo) return <ForwardToAdmin to={forwardTo} />
  if (adminMode) {
    return (
      <ErrorBoundary name="admin" tone="light" full>
        <Suspense fallback={<div className="fixed inset-0 z-40 bg-neutral-50" role="status" aria-label="Loading the admin" />}>
          <BrowserAdmin />
        </Suspense>
      </ErrorBoundary>
    )
  }
  return (
    <ErrorBoundary name="app" full>
      <PlayerApp />
    </ErrorBoundary>
  )
}
