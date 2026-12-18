import { Suspense, useEffect } from 'react'
import { Navigate, Outlet, Route, Routes, useLocation, useParams } from 'react-router-dom'
import { Spinner } from '@/components/ui/Spinner'
import { LandingPage } from '@/features/landing/LandingPage'
import { SignInPage } from '@/features/auth/SignInPage'
import { SignUpPage } from '@/features/auth/SignUpPage'
import { SplashPage } from '@/features/splash/SplashPage'
import { storeReferralCode } from '@/services/referral'
import { useAppStore } from '@/store/useAppStore'
import { adminHostUrl } from './adminRoute'
import { RedirectIfSignedIn, RequireOnboarded, RequireSignedIn } from './guards'
import { lazyPage } from './lazyPage'
import { useSignedInHome } from './navigation'

/*
 * Every route of docs/WEB-APP-SPEC.md 5.1. Only the landing page, sign-in and
 * sign-up (and the splash that precedes them) are in the first download; every
 * other screen is its own file, fetched when first opened (8.5.2). Which
 * package fills which file: apps/miniapp/ROUTES.md.
 */

// Signed-out screens (W1b)
const VerifyPage = lazyPage(() => import('@/features/auth/VerifyPage').then((m) => m.VerifyPage))
const ResetPage = lazyPage(() => import('@/features/auth/ResetPage').then((m) => m.ResetPage))
const ClaimPage = lazyPage(() => import('@/features/auth/ClaimPage').then((m) => m.ClaimPage))
const SetPasswordPage = lazyPage(() => import('@/features/auth/SetPasswordPage').then((m) => m.SetPasswordPage))
const PublicRafflesPage = lazyPage(() => import('@/features/landing/PublicRafflesPage').then((m) => m.PublicRafflesPage))
const OnboardingPage = lazyPage(() => import('@/features/onboarding/OnboardingPage').then((m) => m.OnboardingPage))

// The signed-in shell (framer-motion, the live draw show and the sounds come with it)
const AppShell = lazyPage(() => import('@/components/layout/AppShell').then((m) => m.AppShell))

// Signed-in screens (W2)
const DashboardPage = lazyPage(() => import('@/features/dashboard/DashboardPage').then((m) => m.DashboardPage))
const RafflesPage = lazyPage(() => import('@/features/raffles/RafflesPage').then((m) => m.RafflesPage))
const WalletPage = lazyPage(() => import('@/features/wallet/WalletPage').then((m) => m.WalletPage))
const TopupPage = lazyPage(() => import('@/features/wallet/TopupPage').then((m) => m.TopupPage))
const TopupDonePage = lazyPage(() => import('@/features/wallet/TopupDonePage').then((m) => m.TopupDonePage))
const InboxPage = lazyPage(() => import('@/features/inbox/InboxPage').then((m) => m.InboxPage))
const ProfilePage = lazyPage(() => import('@/features/profile/ProfilePage').then((m) => m.ProfilePage))
const SecurityPage = lazyPage(() => import('@/features/profile/SecurityPage').then((m) => m.SecurityPage))
const HistoryPage = lazyPage(() => import('@/features/profile/HistoryPage').then((m) => m.HistoryPage))
const EntriesPage = lazyPage(() => import('@/features/profile/EntriesPage').then((m) => m.EntriesPage))
const WinsPage = lazyPage(() => import('@/features/profile/WinsPage').then((m) => m.WinsPage))
const ReferralsPage = lazyPage(() => import('@/features/referrals/ReferralsPage').then((m) => m.ReferralsPage))
const KycPage = lazyPage(() => import('@/features/kyc/KycPage').then((m) => m.KycPage))

const routeLoading = (
  <div role="status" aria-label="Loading" className="flex min-h-dvh items-center justify-center">
    <Spinner className="h-8 w-8 text-grape-2" />
  </div>
)

/** /: the splash while boot decides, then the landing page (signed out) or the player's home (signed in) */
function Home() {
  const auth = useAppStore((s) => s.auth)
  const ready = useAppStore((s) => s.booted && s.profile !== null)
  const to = useSignedInHome()
  if (auth === 'signed_out') return <LandingPage />
  if (auth === 'signed_in' && ready) return <Navigate to={to} replace />
  return <SplashPage />
}

/** /r/:code keeps the referral code for the sign-up, then opens it (spec 1.7) */
function ReferralLink() {
  const { code = '' } = useParams()
  const auth = useAppStore((s) => s.auth)
  // A signed-in player opening a friend's link keeps their own account; the code is only for new sign-ups
  if (auth === 'signed_out') storeReferralCode(code)
  if (auth === 'unknown') return <SplashPage />
  return <Navigate to={auth === 'signed_in' ? '/' : '/signup'} replace />
}

/**
 * /admin reached by a link inside the player app: the admin is its own page
 * load (App decides it before the router mounts), on the admin host when the
 * build names one.
 */
function AdminRedirect() {
  useEffect(() => {
    window.location.replace(adminHostUrl() ?? `${window.location.pathname}${window.location.search}`)
  }, [])
  return routeLoading
}

/** Raffle pages a signed-out visitor may see in their public, read-only form */
const PUBLIC_PATH = /^\/raffles(\/|$)/

/** The signed-out frame for the public raffle pages: the same centred column, no tab bar */
function PublicLayout() {
  return (
    // 16 px below the notch in one rule (the safe-top utility next to pt-4 would win and leave 0 px)
    <main className="mx-auto min-h-dvh w-full max-w-[520px] px-4 pb-8 pt-[calc(var(--safe-top)+1rem)]">
      <Suspense fallback={routeLoading}>
        <Outlet />
      </Suspense>
    </main>
  )
}

/** The player's screens in the app shell; the raffle pages also have a public form for signed-out visitors */
function PlayerLayout() {
  const auth = useAppStore((s) => s.auth)
  const { pathname } = useLocation()
  if (auth === 'signed_out' && PUBLIC_PATH.test(pathname)) return <PublicLayout />
  return (
    <RequireOnboarded>
      <AppShell />
    </RequireOnboarded>
  )
}

/** /raffles and /raffles/:id: the deck for a player, the public cards for a visitor */
function RafflesRoute() {
  const signedIn = useAppStore((s) => s.auth === 'signed_in')
  return signedIn ? <RafflesPage /> : <PublicRafflesPage />
}

export function AppRoutes() {
  return (
    <Suspense fallback={routeLoading}>
      <Routes>
        <Route path="/" element={<Home />} />

        {/* Signed out */}
        <Route
          path="/signin"
          element={
            <RedirectIfSignedIn>
              <SignInPage />
            </RedirectIfSignedIn>
          }
        />
        <Route
          path="/signup"
          element={
            <RedirectIfSignedIn>
              <SignUpPage />
            </RedirectIfSignedIn>
          }
        />
        <Route path="/verify" element={<VerifyPage />} />
        <Route path="/reset" element={<ResetPage />} />
        <Route path="/claim" element={<ClaimPage />} />
        <Route path="/r/:code" element={<ReferralLink />} />

        {/* Signed in, before the app proper */}
        <Route
          path="/set-password"
          element={
            <RequireSignedIn>
              <SetPasswordPage />
            </RequireSignedIn>
          }
        />
        <Route
          path="/onboarding"
          element={
            <RequireSignedIn>
              <OnboardingPage />
            </RequireSignedIn>
          }
        />

        <Route path="/admin/*" element={<AdminRedirect />} />

        {/* The app (the raffle pages also serve signed-out visitors) */}
        <Route element={<PlayerLayout />}>
          <Route path="/home" element={<DashboardPage />} />
          <Route path="/raffles" element={<RafflesRoute />} />
          <Route path="/raffles/:id" element={<RafflesRoute />} />
          <Route path="/wallet" element={<WalletPage />} />
          <Route path="/wallet/topup" element={<TopupPage />} />
          <Route path="/wallet/topup/done" element={<TopupDonePage />} />
          <Route path="/inbox" element={<InboxPage />} />
          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/profile/security" element={<SecurityPage />} />
          <Route path="/profile/history" element={<HistoryPage />} />
          <Route path="/profile/entries" element={<EntriesPage />} />
          <Route path="/profile/wins" element={<WinsPage />} />
          <Route path="/referrals" element={<ReferralsPage />} />
          <Route path="/kyc" element={<KycPage />} />
        </Route>

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  )
}
