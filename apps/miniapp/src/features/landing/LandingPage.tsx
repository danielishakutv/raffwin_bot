import { ArrowRight, Gift, RefreshCw, Ticket } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { LogoMark, Wordmark } from '@/components/ui/Logo'
import { useNow } from '@/hooks/useNow'
import { readReferralCode } from '@/services/referral'
import { PublicRaffleCard, PublicRaffleCardSkeleton } from './PublicRaffleCard'
import { splitPublic, usePublicRaffles } from './publicRaffles'

/** The landing page shows a few; the rest are one tap away on /raffles */
const SHOWN = 4
/** Recently drawn raffles shown below the open ones, as proof that draws happen */
const SHOWN_DRAWN = 2

/**
 * The signed-out home at / (docs/WEB-APP-SPEC.md 5.1): the wordmark, one
 * sentence, the raffles that are open right now (live from the public
 * endpoint), Create account and Sign in. Nothing else. Part of the first
 * paint: no framer-motion, no draw show, no sound engine.
 *
 * The raffles are real and come first among the content, so a visitor sees
 * what they could win before being asked for anything.
 */
export function LandingPage() {
  const list = usePublicRaffles()
  const now = useNow(1000)
  const [invited] = useState(() => readReferralCode() !== null)
  const raffles = list.raffles ?? []
  const { live, drawn } = splitPublic(raffles)
  const shown = live.slice(0, SHOWN)

  return (
    <main className="safe-top mx-auto flex min-h-dvh w-full max-w-[520px] flex-col px-5 pb-10">
      <header className="flex items-center justify-between pt-5">
        <span className="inline-flex items-center gap-2">
          <LogoMark size={34} />
          <Wordmark className="text-xl" />
        </span>
        <Link to="/signin" className="tap inline-flex items-center rounded-field px-3 text-[15px] font-bold text-cloud hover:text-sun">
          Sign in
        </Link>
      </header>

      <section className="animate-rise-in pt-10" aria-labelledby="landing-title">
        <h1 id="landing-title" className="text-[34px] font-extrabold leading-[1.1]">
          Win real prizes with <span className="text-brand">Raffs</span>
        </h1>
        <p className="mt-3 max-w-[40ch] text-[16px] leading-7 text-mist">
          Raffle Win runs raffles for phones, gadgets and more: enter with Raffs, watch the draw live, and see every prize up front.
        </p>
        {invited && (
          <p className="mt-4 inline-flex items-center gap-2 rounded-pill bg-mint/15 px-3 py-1.5 text-[13px] font-bold text-mint">
            <Gift size={16} aria-hidden />
            Invited by a friend
          </p>
        )}
        <div className="mt-6 grid grid-cols-1 gap-3 min-[380px]:grid-cols-2">
          <Link
            to="/signup"
            className="tap flex h-14 items-center justify-center gap-2 rounded-field bg-brand px-5 font-display text-base font-bold text-white shadow-glow transition-transform active:scale-[0.96]"
          >
            Create account
          </Link>
          <Link
            to="/signin"
            className="tap flex h-14 items-center justify-center rounded-field surface-2 px-5 font-display text-base font-bold text-cloud transition-transform active:scale-[0.96]"
          >
            Sign in
          </Link>
        </div>
      </section>

      <section className="mt-10" aria-labelledby="landing-open">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="landing-open" className="text-[20px] font-bold">
            Open now
          </h2>
          {live.length > SHOWN && (
            <Link to="/raffles" className="tap inline-flex items-center gap-1 px-1 text-[14px] font-semibold text-mist hover:text-cloud">
              All {live.length} <ArrowRight size={16} aria-hidden />
            </Link>
          )}
        </div>

        <div className="mt-4 flex flex-col gap-3" aria-busy={list.status === 'loading'}>
          {list.status === 'loading' && (
            <>
              <span className="sr-only" role="status">
                Loading the open raffles
              </span>
              <PublicRaffleCardSkeleton />
              <PublicRaffleCardSkeleton />
              <PublicRaffleCardSkeleton />
            </>
          )}

          {shown.map((raffle) => (
            <PublicRaffleCard key={raffle.id} raffle={raffle} now={now} />
          ))}

          {list.status === 'ready' && live.length === 0 && (
            <div className="surface flex flex-col items-center gap-2 rounded-card px-5 py-8 text-center">
              <Ticket size={28} aria-hidden className="text-grape-2" />
              <p className="text-[15px] font-semibold">No raffle is open at this moment</p>
              <p className="max-w-[34ch] text-[14px] text-mist">New raffles open often. Create your account now so you are ready for the next one.</p>
            </div>
          )}

          {list.status === 'error' && (
            <div role="alert" className="flex flex-col items-start gap-3 rounded-card border border-coral/40 bg-coral/10 p-4 text-[14px]">
              <p>{raffles.length ? 'These may be out of date: ' : 'Could not load the open raffles. '}{list.error}</p>
              <button
                type="button"
                onClick={list.reload}
                className="tap inline-flex items-center gap-2 rounded-field surface-2 px-4 font-display font-bold text-cloud"
              >
                <RefreshCw size={16} aria-hidden />
                Try again
              </button>
            </div>
          )}
        </div>
      </section>

      {drawn.length > 0 && (
        <section className="mt-10" aria-labelledby="landing-drawn">
          <h2 id="landing-drawn" className="text-[20px] font-bold">
            Recently drawn
          </h2>
          <div className="mt-4 flex flex-col gap-3">
            {drawn.slice(0, SHOWN_DRAWN).map((raffle) => (
              <PublicRaffleCard key={raffle.id} raffle={raffle} now={now} />
            ))}
          </div>
        </section>
      )}
    </main>
  )
}
