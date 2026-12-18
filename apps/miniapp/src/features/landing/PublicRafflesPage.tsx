import { Clock, LogIn, RefreshCw, ShieldCheck, Ticket, Trophy } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link, useParams } from 'react-router-dom'
import { prizeLabel, type PublicRaffle } from '@raffwin/shared'
import { PageHeader } from '@/components/ui/PageHeader'
import { PrizeVisual } from '@/components/ui/PrizeVisual'
import { RaffsCoin } from '@/components/ui/RaffsCoin'
import { Spinner } from '@/components/ui/Spinner'
import { useNow } from '@/hooks/useNow'
import { formatInt, formatNaira } from '@/services/format'
import { PublicRaffleCard, PublicRaffleCardSkeleton } from './PublicRaffleCard'
import { drawLine, publicStatus, splitPublic, usePublicRaffle, usePublicRaffles } from './publicRaffles'

/**
 * /raffles and /raffles/:id for a signed-out visitor (docs/WEB-APP-SPEC.md
 * 5.1): the same raffles a player sees, read-only, with "Sign in to enter".
 * Signing in comes back to the raffle that was open (?next=). Rendered inside
 * the router's PublicLayout (the page's <main>).
 */
export function PublicRafflesPage() {
  const { id } = useParams()
  return id ? <PublicRaffleDetail key={id} id={id} /> : <PublicRaffleList />
}

function PublicRaffleList() {
  const list = usePublicRaffles()
  const now = useNow(1000)
  const { live, drawn } = splitPublic(list.raffles ?? [])
  return (
    <div className="flex flex-col pb-28">
      <PageHeader title="Open raffles" subtitle="Sign in or create an account to enter." back="/" />
      <div className="flex flex-col gap-3" aria-busy={list.status === 'loading'}>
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
        {live.map((raffle) => (
          <PublicRaffleCard key={raffle.id} raffle={raffle} now={now} headingLevel={2} />
        ))}
        {list.status === 'ready' && live.length === 0 && (
          <div className="surface flex flex-col items-center gap-2 rounded-card px-5 py-8 text-center">
            <Ticket size={28} aria-hidden className="text-grape-2" />
            <p className="text-[15px] font-semibold">No raffle is open at this moment</p>
            <p className="max-w-[34ch] text-[14px] text-mist">New raffles open often. Create your account now so you are ready for the next one.</p>
          </div>
        )}
        {list.status === 'error' && <LoadProblem message={list.error} onRetry={list.reload} />}
      </div>
      {drawn.length > 0 && (
        <section className="mt-8" aria-labelledby="raffles-drawn">
          <h2 id="raffles-drawn" className="text-[18px] font-bold">
            Recently drawn
          </h2>
          <div className="mt-3 flex flex-col gap-3">
            {drawn.map((raffle) => (
              <PublicRaffleCard key={raffle.id} raffle={raffle} now={now} headingLevel={3} />
            ))}
          </div>
        </section>
      )}
      <EnterBar next="/raffles" />
    </div>
  )
}

function PublicRaffleDetail({ id }: { id: string }) {
  const one = usePublicRaffle(id)
  const now = useNow(1000)
  const here = `/raffles/${encodeURIComponent(id)}`

  if (one.status === 'loading') {
    return (
      <div className="flex flex-col">
        <PageHeader title="Raffle" back="/raffles" />
        <div className="flex justify-center py-16">
          <Spinner className="h-8 w-8 text-grape-2" />
        </div>
      </div>
    )
  }
  if (one.status === 'missing' || one.status === 'error') {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Raffle" back="/raffles" />
        {one.status === 'missing' ? (
          <div className="surface flex flex-col items-center gap-3 rounded-card px-5 py-8 text-center">
            <p className="text-[15px] font-semibold">This raffle is no longer open</p>
            <Link to="/raffles" className="tap inline-flex items-center rounded-field surface-2 px-5 font-display font-bold text-cloud">
              See the open raffles
            </Link>
          </div>
        ) : (
          <LoadProblem message={one.error} onRetry={one.reload} />
        )}
      </div>
    )
  }

  const raffle = one.raffle
  const status = publicStatus(raffle, now)
  return (
    <article className="flex flex-col pb-28">
      <PageHeader title={raffle.prizeName} subtitle={raffle.model || raffle.category} back="/raffles" />
      <div className="relative aspect-[4/3] w-full overflow-hidden rounded-card" style={{ background: `hsl(${raffle.hue} 60% 22%)` }}>
        <PrizeVisual kind={raffle.kind} hue={raffle.hue} imageUrl={raffle.imageUrl} imageStyle={raffle.imageStyle} className="h-full w-full" />
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-3">
        <Fact label="One entry">
          <span className="inline-flex items-center gap-1.5">
            <RaffsCoin size={18} />
            <span className="nums">{formatInt(raffle.entryPriceRaffs)} Raffs</span>
          </span>
        </Fact>
        <Fact label="Worth">
          <span className="nums">{formatNaira(raffle.marketPriceNaira)}</span>
        </Fact>
        <Fact label="Draw">
          <span className="inline-flex items-center gap-1.5">
            <Clock size={16} aria-hidden className="text-mist" />
            <span className="nums">{drawLine(raffle, now)}</span>
          </span>
        </Fact>
        <Fact label="Entries taken">
          <span className="nums">
            {formatInt(raffle.entriesCount)}
            {raffle.entriesTarget > 0 ? ` of ${formatInt(raffle.entriesTarget)}` : ''}
          </span>
        </Fact>
      </dl>

      {raffle.description && <p className="mt-5 whitespace-pre-line text-[15px] leading-7 text-mist">{raffle.description}</p>}

      <Prizes raffle={raffle} />

      {raffle.rules.length > 0 && (
        <section className="mt-6" aria-labelledby="public-rules">
          <h2 id="public-rules" className="text-[17px] font-bold">
            Rules for this raffle
          </h2>
          <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-5 text-[14px] leading-6 text-mist">
            {raffle.rules.map((rule) => (
              <li key={rule}>{rule}</li>
            ))}
          </ul>
        </section>
      )}

      {raffle.seedCommitment && (
        <p className="mt-6 flex items-start gap-2 text-[13px] leading-5 text-mist">
          <ShieldCheck size={16} aria-hidden className="mt-0.5 shrink-0 text-mint" />
          The draw is fixed in advance and published after it, so anyone can check it. Fingerprint:{' '}
          <span className="break-all font-mono text-[12px]">{raffle.seedCommitment.slice(0, 16)}</span>
        </p>
      )}

      <EnterBar next={here} closed={status === 'drawn' || status === 'drawing'} />
    </article>
  )
}

function Prizes({ raffle }: { raffle: PublicRaffle }) {
  if (raffle.winners.length === 0) return null
  return (
    <section className="mt-6" aria-labelledby="public-prizes">
      <h2 id="public-prizes" className="text-[17px] font-bold">
        {raffle.winners.length === 1 ? 'The prize' : `${raffle.winners.length} prizes`}
      </h2>
      <ol className="mt-2 flex flex-col gap-2">
        {raffle.winners.map((slot) => (
          <li key={slot.position} className="surface flex items-center gap-3 rounded-field px-3.5 py-3">
            <Trophy size={18} aria-hidden className={slot.position === 1 ? 'text-sun' : 'text-mist'} />
            <span className="min-w-0 flex-1">
              <span className="block text-[12px] font-semibold text-mist">{prizeLabel(slot.position, raffle.winners.length)}</span>
              <span className="block truncate text-[15px] font-semibold">{slot.prizeItem}</span>
            </span>
            {slot.name && <span className="shrink-0 text-[13px] font-semibold text-mint">{slot.name}</span>}
          </li>
        ))}
      </ol>
    </section>
  )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="surface flex flex-col gap-1 rounded-field px-3.5 py-3">
      <dt className="text-[12px] font-semibold text-mist">{label}</dt>
      <dd className="text-[15px] font-bold text-cloud">{children}</dd>
    </div>
  )
}

function LoadProblem({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-start gap-3 rounded-card border border-coral/40 bg-coral/10 p-4 text-[14px]">
      <p>{message}</p>
      <button type="button" onClick={onRetry} className="tap inline-flex items-center gap-2 rounded-field surface-2 px-4 font-display font-bold text-cloud">
        <RefreshCw size={16} aria-hidden />
        Try again
      </button>
    </div>
  )
}

/** Fixed at the bottom, in thumb reach: the one thing a visitor can do here */
function EnterBar({ next, closed = false }: { next: string; closed?: boolean }) {
  const q = `?next=${encodeURIComponent(next)}`
  return (
    <div className="fixed inset-x-0 bottom-0 z-30 border-t border-white/10 bg-ink/90 backdrop-blur-md safe-bottom">
      <div className="mx-auto flex w-full max-w-[520px] gap-3 px-4 py-3">
        <Link
          to={`/signin${q}`}
          className="tap flex h-12 flex-1 items-center justify-center gap-2 rounded-field bg-brand px-4 font-display font-bold text-white shadow-glow transition-transform active:scale-[0.96]"
        >
          <LogIn size={18} aria-hidden />
          {closed ? 'Sign in' : 'Sign in to enter'}
        </Link>
        <Link
          to={`/signup${q}`}
          className="tap flex h-12 items-center justify-center rounded-field surface-2 px-4 font-display font-bold text-cloud transition-transform active:scale-[0.96]"
        >
          Create account
        </Link>
      </div>
    </div>
  )
}
