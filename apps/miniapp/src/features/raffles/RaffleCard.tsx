import { Clock, Trophy, Users } from 'lucide-react'
import { Chip } from '@/components/ui/Chip'
import { imagesOf, imageStyleOf } from '@raffwin/shared'
import { cn } from '@/components/ui/cn'
import { Countdown } from '@/components/ui/Countdown'
import { CARD_PHOTO_HEIGHT } from '@/components/ui/photoStyle'
import { PrizeGallery } from '@/components/ui/PrizeGallery'
import { ProgressBar } from '@/components/ui/ProgressBar'
import { RaffsCoin } from '@/components/ui/RaffsCoin'
import { Spinner } from '@/components/ui/Spinner'
import { useNowAt } from '@/hooks/useNowAt'
import { prizeLabel, trophyClass, winnerName, winnersLabel } from '@/data/prizes'
import { CLOSING_SOON_MS, getRaffleStatus, isUrgent, STATUS_LABEL, URGENT_MS } from '@/data/raffleStatus'
import type { Raffle } from '@/data/types'
import { formatDate, formatInt, formatRaffs } from '@/services/format'
import { MarketValue } from '@/components/ui/MarketValue'
import { audienceLabel, useEligibility } from './eligibility'

interface RaffleCardProps {
  raffle: Raffle
  onOpen: () => void
  onEnter: () => void
}

/** The ticket. Top: prize on its own gradient. Stub: pool, price, countdown, CTA. */
export function RaffleCard({ raffle, onOpen, onEnter }: RaffleCardProps) {
  // The card changes look only at these moments; the Countdown inside ticks by itself.
  // Every card re-rendering every second was the deck's steadiest load on phones.
  const deadline = Date.parse(raffle.deadline)
  const now = useNowAt([deadline - CLOSING_SOON_MS, deadline - URGENT_MS, deadline])
  const status = getRaffleStatus(raffle, now)
  const urgent = isUrgent(raffle, now)
  const progress = raffle.entriesCount / raffle.entriesTarget
  // Fixed price in Raffs
  const cost = raffle.entryPriceRaffs
  const live = status === 'open' || status === 'closing_soon'
  const eligible = useEligibility(raffle)
  const forWhom = audienceLabel(raffle)
  // Not for this player: the button opens the details, which say why
  const canTap = live && eligible.ok

  const statusTone = { open: 'mint', closing_soon: 'magenta', drawing: 'sun', drawn: 'neutral' } as const

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen()
        }
      }}
      className="flex h-full w-full cursor-pointer select-none flex-col overflow-hidden rounded-card shadow-float"
      aria-label={`${raffle.prizeName}, ${STATUS_LABEL[status]}`}
    >
      {/* Prize panel */}
      <div
        className="relative overflow-hidden px-5 pb-4 pt-4"
        style={{
          backgroundImage: `linear-gradient(150deg, hsl(${raffle.hue} 80% 48%) 0%, hsl(${(raffle.hue + 45) % 360} 85% 42%) 100%)`,
        }}
      >
        <div className="pointer-events-none absolute -right-12 -top-16 h-44 w-44 rounded-full bg-white/20 blur-2xl" />
        <div className="pointer-events-none absolute -left-10 bottom-0 h-32 w-32 rounded-full bg-ink/30 blur-2xl" />
        <div className="relative flex items-center justify-between">
          <Chip tone={statusTone[status]} className="bg-ink/50" icon={status === 'drawing' ? <Spinner className="h-3 w-3" /> : undefined}>
            {STATUS_LABEL[status]}
          </Chip>
          <span className="rounded-pill bg-white/20 px-2.5 py-1 text-[11px] font-bold text-white">
            {raffle.category}
          </span>
        </div>
        <div className={cn('relative mx-auto mt-2 [transform:translateZ(30px)]', raffle.imageUrl ? cn('w-full max-w-[17rem]', CARD_PHOTO_HEIGHT[imageStyleOf(raffle.imageStyle).size]) : 'h-40 w-40')}>
          {/* The shadow sits outside the photos' clip, so it shows under every photo of a set */}
          <div className={cn('h-full w-full drop-shadow-[0_18px_24px_rgba(0,0,0,0.35)]', live && 'animate-bob will-change-transform')}>
            <PrizeGallery
              kind={raffle.kind}
              hue={raffle.hue}
              images={imagesOf(raffle)}
              rounded="rounded-2xl ring-1 ring-white/25 shadow-[0_18px_30px_-8px_rgba(0,0,0,0.5)]"
              className="h-full w-full"
            />
          </div>
        </div>
        {status === 'drawn' && (
          <div className="pointer-events-none absolute right-4 top-14 rotate-[-14deg] rounded-lg border-[3px] border-sun px-3 py-1 font-display text-xl font-extrabold tracking-wider text-sun opacity-90">
            DRAWN
          </div>
        )}
        <div className="relative mt-1">
          <h3 className="font-display text-[22px] font-extrabold leading-tight text-white">{raffle.prizeName}</h3>
          <p className="mt-0.5 truncate text-[12px] font-semibold text-white/80">{raffle.model}</p>
          <MarketValue naira={raffle.marketPriceNaira} className="mt-2" />
        </div>
      </div>

      {/* Perforated seam with notches */}
      <div className="relative bg-ink-2">
        <div className="mx-4 perforation opacity-40" />
        <span className="absolute -left-3 top-1/2 h-6 w-6 -translate-y-1/2 rounded-full bg-ink" />
        <span className="absolute -right-3 top-1/2 h-6 w-6 -translate-y-1/2 rounded-full bg-ink" />
      </div>

      {/* Stub */}
      <div className="flex flex-1 flex-col bg-ink-2 px-5 pb-5 pt-4">
        {status === 'drawn' ? (
          <div className="flex flex-col gap-2">
            <p className="text-[12px] font-semibold text-mist">Drawn {raffle.drawnAt ? formatDate(raffle.drawnAt) : ''}</p>
            {raffle.winners.map((w) => (
              <div key={w.position} className="flex items-center gap-2 text-[13px]">
                <Trophy size={14} className={trophyClass(w.position)} />
                <span className="w-10 shrink-0 font-bold text-mist">{prizeLabel(w.position, raffle.winners.length)}</span>
                <span className="truncate font-bold">{winnerName(w)}</span>
                <span className="ml-auto truncate text-haze">{w.prizeItem}</span>
              </div>
            ))}
          </div>
        ) : (
          <>
            <div className="flex items-end justify-between gap-2">
              <div>
                <p className="text-[12px] font-semibold text-mist">Entry pool</p>
                <p className="nums text-[18px] font-extrabold">{formatRaffs(raffle.entriesTarget * raffle.entryPriceRaffs)}</p>
              </div>
              <p className="flex items-center gap-1 text-[12px] font-semibold text-mist">
                <Users size={14} />
                <span className="nums text-cloud">{formatInt(raffle.entriesCount)}</span> / {formatInt(raffle.entriesTarget)} entries
              </p>
            </div>
            <ProgressBar value={progress} className="mt-2" tone={urgent ? 'sun' : 'brand'} height={8} />
            <div className="mt-4 grid grid-cols-2 gap-3">
              <div className="rounded-2xl bg-white/5 p-3">
                <p className="text-[11px] font-semibold text-mist">Entry cost</p>
                <p className="mt-1 flex items-center gap-1.5 text-[16px] font-extrabold">
                  <RaffsCoin size={16} />
                  <span className="nums">{formatInt(cost)}</span>
                </p>
              </div>
              <div className={cn('rounded-2xl p-3', urgent ? 'bg-magenta/15' : 'bg-white/5')}>
                <p className="flex items-center gap-1 text-[11px] font-semibold text-mist">
                  <Clock size={12} /> {status === 'drawing' ? 'Draw' : 'Draw in'}
                </p>
                <Countdown target={raffle.deadline} className="mt-1 text-[16px]" />
              </div>
            </div>
            <p className="mt-3 flex items-center gap-1.5 text-[12px] font-semibold text-mist">
              <Trophy size={13} className="shrink-0 text-sun" />
              <span className="line-clamp-2">
                {winnersLabel(raffle.winners.length)}: {raffle.winners.map((w) => w.prizeItem).join(', ')}
              </span>
            </p>
          </>
        )}

        <div className="mt-auto pt-4">
          {forWhom && status !== 'drawn' && <p className="mb-2 text-center text-[12px] font-bold text-sun">{forWhom}</p>}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              if (live && !eligible.ok) onOpen()
              else onEnter()
            }}
            className={cn(
              'tap flex h-12 w-full items-center justify-center gap-2 rounded-field font-display text-[15px] font-bold transition-transform duration-100 active:scale-[0.94]',
              canTap ? 'bg-brand text-white shadow-glow' : live ? 'glass text-mist' : status === 'drawing' ? 'bg-sunny text-ink shadow-glow-sun' : 'glass text-cloud',
              canTap && 'animate-pulse-glow',
            )}
          >
            {canTap ? 'Enter raffle' : live ? 'Not open to you' : status === 'drawing' ? 'Drawing now' : 'See the winners'}
          </button>
        </div>
      </div>
    </div>
  )
}
