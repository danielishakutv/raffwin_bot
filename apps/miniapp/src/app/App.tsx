import { lazy, Suspense, useEffect, useState } from 'react'
import { HashRouter, useNavigate } from 'react-router-dom'
import { resumeStored, takeResetFromUrl, unlockFromUrl } from '@/features/admin/adminSession'
import { useBrowserAdminRoute } from '@/features/admin/browserMode'
import { AppRoutes } from './router'
import { TelegramGate } from './TelegramGate'
import { Orbs } from '@/components/ui/Orbs'
import { StagingBadge } from '@/components/ui/StagingBadge'
import { Toaster } from '@/components/ui/Toast'
import { useLiveSync } from '@/hooks/useLiveSync'
import { useRateLifecycle } from '@/hooks/useRateLifecycle'
import { env } from '@/services/env'
import { installAudioUnlock } from '@/services/sound'
import { initTelegram, isInsideTelegram } from '@/services/telegram'
import { useAppStore } from '@/store/useAppStore'

/**
 * Opened from the bot's "Open admin" button: exchange the one-time ticket, then
 * go to the admin screen. Otherwise resume a stored super admin session, if any.
 */
function AdminTicket() {
  const navigate = useNavigate()
  useEffect(() => {
    // The bot's one-time "Reset password" button: straight to the reset page
    if (takeResetFromUrl()) {
      navigate('/admin-reset', { replace: true })
      return
    }
    void unlockFromUrl().then((hadTicket) => {
      if (hadTicket) navigate('/admin', { replace: true })
      else void resumeStored()
    })
  }, [navigate])
  return null
}

// Desktop admin (#/admin in a normal browser): its own sign-in, no player boot, no gate
const BrowserAdmin = lazy(() => import('@/features/admin/BrowserAdmin').then((m) => ({ default: m.BrowserAdmin })))

/** Mounted inside the gate so these loops only run for real sessions. */
function RateLifecycle() {
  // Counts, balance and raffle states stay current without a refresh
  useLiveSync()
  // The hourly Raff rate (Home and Wallet); GET /v1/rate needs a signed-in player
  const signedIn = useAppStore((s) => s.booted && s.profile !== null)
  useRateLifecycle(signedIn)
  return null
}

/**
 * Root. Decides between the Telegram gate and the app, boots the store and
 * wires the one-time platform hooks (Telegram ready/expand, audio unlock).
 *
 * Routing is hash-based (#/home) because the app is served from GitHub Pages,
 * which cannot rewrite deep links to index.html.
 */
export function App() {
  const [gated] = useState(() => !isInsideTelegram() && !env.allowBrowser)
  const browserAdmin = useBrowserAdminRoute()
  const boot = useAppStore((s) => s.boot)

  useEffect(() => {
    initTelegram()
    return installAudioUnlock()
  }, [])

  useEffect(() => {
    if (!gated && !browserAdmin) void boot()
  }, [gated, browserAdmin, boot])

  if (browserAdmin) {
    return (
      <Suspense fallback={<div className="fixed inset-0 z-40 bg-neutral-50" aria-label="Loading the admin" />}>
        <BrowserAdmin />
      </Suspense>
    )
  }
  if (gated) return <TelegramGate />

  return (
    <HashRouter>
      <Orbs />
      <StagingBadge />
      <Toaster />
      <RateLifecycle />
      <AdminTicket />
      <AppRoutes />
    </HashRouter>
  )
}
