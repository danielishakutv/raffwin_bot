import type { ReactNode } from 'react'
import { Navigate, useLocation, useSearchParams } from 'react-router-dom'
import { Spinner } from '@/components/ui/Spinner'
import { useAppStore } from '@/store/useAppStore'
import { safeNext } from './navigation'

/** While boot decides, or the account loads on a deep link; says why if loading failed (boot retries by itself) */
function Booting() {
  const bootError = useAppStore((s) => s.bootError)
  const booting = useAppStore((s) => s.booting)
  const boot = useAppStore((s) => s.boot)
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-3 px-6 text-center" aria-busy={!bootError}>
      {bootError ? (
        <div role="alert" className="flex flex-col items-center gap-3">
          <p className="max-w-[320px] text-[14px] text-coral">{bootError}</p>
          <button
            type="button"
            disabled={booting}
            onClick={() => void boot()}
            className="tap rounded-field surface-2 px-5 font-display font-bold text-cloud disabled:opacity-60"
          >
            Try again
          </button>
        </div>
      ) : (
        <Spinner className="h-8 w-8 text-grape-2" />
      )}
    </div>
  )
}

/** Signed-out visitors go to sign-in, keeping the page they wanted in ?next= (spec 5.1) */
function ToSignIn() {
  const { pathname, search } = useLocation()
  const reason = useAppStore((s) => s.signOutReason)
  // Pressing Sign out ends at the landing page, not at "sign in to see your profile"
  if (reason === 'user') return <Navigate to="/" replace />
  return <Navigate to={`/signin?next=${encodeURIComponent(pathname + search)}`} replace />
}

/** Signed in, with the account loaded */
export function RequireSignedIn({ children }: { children: ReactNode }) {
  const auth = useAppStore((s) => s.auth)
  const booted = useAppStore((s) => s.booted)
  const hasProfile = useAppStore((s) => s.profile !== null)
  if (auth === 'signed_out') return <ToSignIn />
  if (auth === 'unknown' || !booted || !hasProfile) return <Booting />
  return children
}

/**
 * Signed in, password set, onboarding done: the app's own screens. An account
 * from Telegram that has no password yet is asked for one first (spec 1.5.3);
 * a first-time player goes through onboarding (welcome, how it works, rules).
 */
export function RequireOnboarded({ children }: { children: ReactNode }) {
  const needsPassword = useAppStore((s) => s.profile?.hasPassword === false)
  const onboardingComplete = useAppStore((s) => s.onboardingComplete)
  return (
    <RequireSignedIn>
      {needsPassword ? <Navigate to="/set-password" replace /> : !onboardingComplete ? <Navigate to="/onboarding" replace /> : children}
    </RequireSignedIn>
  )
}

/** Sign-in and sign-up: a signed-in player goes on to ?next= or home instead */
export function RedirectIfSignedIn({ children }: { children: ReactNode }) {
  const auth = useAppStore((s) => s.auth)
  const [params] = useSearchParams()
  if (auth === 'unknown') return <Booting />
  if (auth === 'signed_in') return <Navigate to={safeNext(params.get('next')) ?? '/'} replace />
  return children
}
