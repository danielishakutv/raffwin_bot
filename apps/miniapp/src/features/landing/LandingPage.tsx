import { Link } from 'react-router-dom'
import { LogoMark, Wordmark } from '@/components/ui/Logo'

/**
 * PLACEHOLDER (package W1b fills it in; see apps/miniapp/ROUTES.md).
 * The signed-out home at /: wordmark, one sentence, the open raffles
 * (api.getPublicRaffles), "Create account" and "Sign in". Part of the first
 * paint: no framer-motion, no draw show, no sound engine.
 */
export function LandingPage() {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[520px] flex-col items-center justify-center gap-4 px-6 text-center">
      <LogoMark size={72} />
      <h1>
        <Wordmark className="text-4xl" />
      </h1>
      <p className="text-[15px] text-mist">Enter raffles with Raffs. Win real prizes.</p>
      <div className="mt-4 flex w-full flex-col gap-3">
        <Link to="/signup" className="tap flex h-12 items-center justify-center rounded-field bg-brand font-display font-bold text-white">
          Create account
        </Link>
        <Link to="/signin" className="tap flex h-12 items-center justify-center rounded-field surface-2 font-display font-bold text-cloud">
          Sign in
        </Link>
      </div>
    </main>
  )
}
