import { Clock } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { PublicRaffle } from '@raffwin/shared'
import { PrizeVisual } from '@/components/ui/PrizeVisual'
import { RaffsCoin } from '@/components/ui/RaffsCoin'
import { cn } from '@/components/ui/cn'
import { formatInt, formatNaira } from '@/services/format'
import { drawLine, publicStatus } from './publicRaffles'

/**
 * A raffle as a visitor sees it: the prize, what it is worth, what one entry
 * costs, when it draws and how many entries are taken. The whole card is one
 * link to its public page. No framer-motion: the landing page shows these.
 */
export function PublicRaffleCard({ raffle, now, headingLevel = 3 }: { raffle: PublicRaffle; now: number; headingLevel?: 2 | 3 }) {
  const status = publicStatus(raffle, now)
  const filled = raffle.entriesTarget > 0 ? Math.min(1, raffle.entriesCount / raffle.entriesTarget) : 0
  const Heading = headingLevel === 2 ? 'h2' : 'h3'
  return (
    <Link
      to={`/raffles/${encodeURIComponent(raffle.id)}`}
      className="surface group flex gap-4 rounded-card p-3 shadow-card transition-transform duration-150 hover:-translate-y-0.5 active:scale-[0.98]"
    >
      <span className="relative block h-24 w-24 shrink-0 overflow-hidden rounded-2xl" style={{ background: `hsl(${raffle.hue} 60% 22%)` }}>
        <PrizeVisual kind={raffle.kind} hue={raffle.hue} imageUrl={raffle.imageUrl} imageStyle={raffle.imageStyle} className="h-full w-full" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col justify-between gap-1.5 py-0.5">
        <span className="min-w-0">
          <Heading className="truncate text-[16px] font-bold leading-snug text-cloud">{raffle.prizeName}</Heading>
          <span className="block truncate text-[13px] text-mist">
            Worth <span className="nums font-semibold text-cloud">{formatNaira(raffle.marketPriceNaira)}</span>
            {raffle.winners.length > 1 ? ` and ${raffle.winners.length - 1} more prize${raffle.winners.length > 2 ? 's' : ''}` : ''}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
          <span className="inline-flex items-center gap-1 font-bold text-sun">
            <RaffsCoin size={16} />
            <span className="nums">{formatInt(raffle.entryPriceRaffs)}</span>
            <span className="font-semibold text-mist">per entry</span>
          </span>
          <span className={cn('inline-flex items-center gap-1 font-semibold', status === 'closing_soon' ? 'text-magenta-2' : 'text-mist')}>
            <Clock size={14} aria-hidden />
            <span className="nums">{drawLine(raffle, now)}</span>
          </span>
        </span>
        {raffle.entriesTarget > 0 && status !== 'drawn' && (
          <span className="flex items-center gap-2">
            <span className="h-1.5 flex-1 overflow-hidden rounded-pill bg-white/10" aria-hidden>
              <span className="block h-full rounded-pill bg-brand" style={{ width: `${Math.round(filled * 100)}%` }} />
            </span>
            <span className="nums shrink-0 text-[12px] text-mist">
              {formatInt(raffle.entriesCount)} of {formatInt(raffle.entriesTarget)} entries
            </span>
          </span>
        )}
      </span>
    </Link>
  )
}

/** The shape of a card while the list loads, so nothing jumps when it arrives */
export function PublicRaffleCardSkeleton() {
  return (
    <div className="surface flex gap-4 rounded-card p-3" aria-hidden>
      <span className="h-24 w-24 shrink-0 animate-pulse rounded-2xl bg-white/8" />
      <span className="flex flex-1 flex-col gap-2 py-1">
        <span className="h-4 w-3/4 animate-pulse rounded-pill bg-white/10" />
        <span className="h-3 w-1/2 animate-pulse rounded-pill bg-white/8" />
        <span className="mt-auto h-3 w-2/3 animate-pulse rounded-pill bg-white/8" />
      </span>
    </div>
  )
}
