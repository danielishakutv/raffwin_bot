import { LogoMark } from '@/components/ui/Logo'
import { useAppStore } from '@/store/useAppStore'

const word = ['R', 'a', 'f', 'f', 'l', 'e', ' ', 'W', 'i', 'n']

/**
 * Shown at / only while boot is deciding (refreshing a session, loading the
 * account). No minimum hold: the moment boot finishes, the route moves on
 * (docs/WEB-APP-SPEC.md 8.5.2). The animation is CSS, because this screen is
 * part of the first paint. If loading fails it says why; boot also retries by
 * itself with back-off.
 */
export function SplashPage() {
  const bootError = useAppStore((s) => s.bootError)
  const booting = useAppStore((s) => s.booting)
  const boot = useAppStore((s) => s.boot)

  return (
    <main className="relative flex min-h-dvh flex-col items-center justify-center overflow-hidden px-6 text-center" aria-busy={!bootError}>
      <LogoMark size={112} className="splash-mark drop-shadow-[0_24px_50px_rgba(242,53,141,0.45)]" />
      <h1 className="mt-6 flex font-display text-[40px] font-extrabold tracking-tight" aria-label="Raffle Win">
        {word.map((ch, i) => (
          <span key={i} aria-hidden className={`splash-letter ${i >= 7 ? 'text-sun' : 'text-cloud'}`} style={{ animationDelay: `${300 + i * 40}ms` }}>
            {ch === ' ' ? ' ' : ch}
          </span>
        ))}
      </h1>
      <p className="mt-2 text-[15px] text-mist">Enter raffles. Win real prizes.</p>
      {bootError ? (
        <div role="alert" className="mt-8 flex flex-col items-center gap-3">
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
        <div className="absolute bottom-16 h-1 w-24 overflow-hidden rounded-pill bg-white/10" role="status" aria-label="Loading">
          <span className="block h-full w-1/2 animate-shimmer rounded-pill bg-brand" />
        </div>
      )}
    </main>
  )
}
