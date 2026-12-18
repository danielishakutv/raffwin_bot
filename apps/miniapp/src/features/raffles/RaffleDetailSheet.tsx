import { Check, CircleDashed, Clock, Fingerprint, ListChecks, ShieldCheck, Ticket, Trophy, Users } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { track } from '@/services/track'
import { type EntryRule, type PlayerStats, CONSOLATION_METHOD, DRAW_METHOD, drawRuleText, FALLBACK_LABEL, imagesOf, imageStyleOf, minEntriesToDraw } from '@raffwin/shared'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Chip } from '@/components/ui/Chip'
import { cn } from '@/components/ui/cn'
import { Countdown } from '@/components/ui/Countdown'
import { CARD_PHOTO_HEIGHT } from '@/components/ui/photoStyle'
import { PrizeGallery } from '@/components/ui/PrizeGallery'
import { medalClass, prizeLabel, winnersLabel } from '@/data/prizes'
import { ProgressBar } from '@/components/ui/ProgressBar'
import { RaffsCoin } from '@/components/ui/RaffsCoin'
import { Sheet } from '@/components/ui/Sheet'
import { Spinner } from '@/components/ui/Spinner'
import { useNow } from '@/hooks/useNow'
import { getRaffleStatus, STATUS_LABEL } from '@/data/raffleStatus'
import type { Raffle } from '@/data/types'
import { formatDateTime, formatInt, formatRaffs, formatRelative } from '@/services/format'
import { useAppStore } from '@/store/useAppStore'
import { DrawReveal } from './DrawReveal'
import { EnterRaffleSheet } from './EnterRaffleSheet'
import { MarketValue } from '@/components/ui/MarketValue'
import { audienceLabel, playerConditionText, ruleViews, useEligibility, useRuleStats } from './eligibility'

interface RaffleDetailSheetProps {
  raffle: Raffle | null
  onClose: () => void
  /** Open the enter flow immediately (from the card's Enter button) */
  enterImmediately?: boolean
  onEnterHandled?: () => void
}

/** How anyone can check the draw: the seed's fingerprint before it, the seed and winning tickets after. */
function DrawProof({ raffle }: { raffle: Raffle }) {
  const tickets = [...raffle.winners].sort((a, b) => a.position - b.position).map((w) => w.ticket)
  return (
    <section>
      <h4 className="flex items-center gap-2 text-[15px] font-bold">
        <Fingerprint size={16} className="text-electric-2" /> Check this draw
      </h4>
      <div className="mt-2 flex flex-col gap-2 rounded-card bg-white/5 p-4 text-[12px] leading-5 text-mist">
        <p>
          Seed fingerprint (SHA-256), fixed when the raffle opened:
          <code className="mt-0.5 block break-all font-mono text-[11px] text-cloud">{raffle.seedCommitment}</code>
        </p>
        {raffle.drawSeed ? (
          <>
            <p>
              Seed, published with the winners:
              <code className="mt-0.5 block break-all font-mono text-[11px] text-cloud">{raffle.drawSeed}</code>
            </p>
            <p>
              Raffle id <code className="break-all font-mono text-[11px] text-cloud">{raffle.id}</code>, {formatInt(raffle.entriesCount)} tickets sold, winning tickets{' '}
              <span className="nums font-bold text-cloud">{tickets.filter((t) => t !== null).map((t) => `#${t}`).join(', ')}</span> (1st first).
            </p>
            {raffle.passedTickets.length > 0 && (
              <p>
                Passed over because the owner did not meet the winner conditions at the draw:{' '}
                <span className="nums font-bold text-cloud">{raffle.passedTickets.map((t) => `#${t}`).join(', ')}</span>.
              </p>
            )}
            <p className="text-haze">{raffle.outcome === 'consolation' ? CONSOLATION_METHOD : DRAW_METHOD}</p>
          </>
        ) : (
          <p className="text-haze">The seed itself appears here with the winners, so anyone can check that they came from it.</p>
        )}
      </div>
    </section>
  )
}

/** A raffle's entry or winner rules for this player: each condition, ticked when met, with where they stand */
function RuleChecklist({ title, icon, rules, stats, note }: { title: string; icon: ReactNode; rules: EntryRule[]; stats: PlayerStats | null; note?: string }) {
  return (
    <section>
      <h4 className="flex items-center gap-2 text-[15px] font-bold">
        {icon} {title}
      </h4>
      {note && <p className="mt-1 text-[12px] leading-5 text-haze">{note}</p>}
      <div className="mt-2 flex flex-col gap-2">
        {ruleViews(rules, stats).map((v) => (
          <div key={v.rule.id} className={cn('rounded-card p-3', v.met ? 'bg-mint/10' : 'bg-white/5')}>
            {v.rule.match === 'any' && v.rule.conditions.length > 1 && <p className="mb-1.5 text-[12px] font-semibold text-haze">Any one of these:</p>}
            <ul className="flex flex-col gap-1.5">
              {v.conditions.map(({ condition, met }) => (
                <li key={condition.kind} className="flex items-start gap-2 text-[13px] leading-5">
                  {met ? <Check size={15} className="mt-0.5 shrink-0 text-mint" aria-label="Met" /> : <CircleDashed size={15} className="mt-0.5 shrink-0 text-haze" aria-label="Not yet" />}
                  <span className={met ? 'text-cloud' : 'text-mist'}>{playerConditionText(condition, stats ?? undefined)}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  )
}

/** Full prize details, winner slots, rules, my entries and the Enter CTA. */
export function RaffleDetailSheet({ raffle, onClose, enterImmediately = false, onEnterHandled }: RaffleDetailSheetProps) {
  const [entering, setEntering] = useState(false)
  const now = useNow(1000)
  const entries = useAppStore((s) => s.entries)

  const open = !!raffle
  const status = raffle ? getRaffleStatus(raffle, now) : 'open'
  const live = status === 'open' || status === 'closing_soon'
  const myEntries = raffle ? entries.filter((e) => e.raffleId === raffle.id) : []
  const myTickets = myEntries.reduce((sum, e) => sum + e.qty, 0)
  const cost = raffle ? raffle.entryPriceRaffs : null
  const eligible = useEligibility(raffle)
  const forWhom = raffle ? audienceLabel(raffle) : null
  const ruleStats = useRuleStats(raffle)
  const entryRules = raffle?.audience?.rules ?? []
  const winRules = raffle?.audience?.winRules ?? []
  const showEnter = open && eligible.ok && (entering || (enterImmediately && live))

  // One view each time a raffle's page opens, for the admin Analytics tab
  const viewedId = raffle?.id
  useEffect(() => {
    if (viewedId) track({ kind: 'raffle_view', refId: viewedId })
  }, [viewedId])

  const closeEnter = () => {
    setEntering(false)
    onEnterHandled?.()
  }

  return (
    <>
      <Sheet open={open} onClose={onClose} title={raffle?.prizeName}>
        {raffle && (
          <div className="flex flex-col gap-5 pb-20">
            <div
              className="relative overflow-hidden rounded-card p-4"
              style={{
                backgroundImage: `linear-gradient(150deg, hsl(${raffle.hue} 80% 48%) 0%, hsl(${(raffle.hue + 45) % 360} 85% 42%) 100%)`,
              }}
            >
              <div className="pointer-events-none absolute -right-12 -top-16 h-44 w-44 rounded-full bg-white/20 blur-2xl" />
              {/* A photo gets the full width, so its own shape is kept; the illustration sits beside the text */}
              <div className={cn('relative flex gap-4', raffle.imageUrl ? 'flex-col' : 'items-center')}>
                <div
                  className={cn(
                    'shrink-0 drop-shadow-[0_18px_24px_rgba(0,0,0,0.35)]',
                    raffle.imageUrl ? cn('w-full', CARD_PHOTO_HEIGHT[imageStyleOf(raffle.imageStyle).size]) : 'h-32 w-32',
                  )}
                >
                  <PrizeGallery kind={raffle.kind} hue={raffle.hue} images={imagesOf(raffle)} rounded="rounded-2xl ring-1 ring-white/25" className="h-full w-full" />
                </div>
                <div className="min-w-0">
                  <Chip tone="neutral" className="bg-ink/40 text-white backdrop-blur" icon={status === 'drawing' ? <Spinner className="h-3 w-3" /> : undefined}>
                    {STATUS_LABEL[status]}
                  </Chip>
                  <p className="mt-2 text-[13px] font-semibold text-white/85">{raffle.model}</p>
                  <MarketValue naira={raffle.marketPriceNaira} className="mt-1" />
                </div>
              </div>
            </div>

            <p className="text-[14px] leading-6 text-mist">{raffle.description}</p>

            <section className="rounded-card bg-white/5 p-4">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-mist">
                <Clock size={14} /> {status === 'drawn' ? 'Drawn' : status === 'drawing' ? 'Draw' : 'Draw in'}
              </div>
              {status === 'drawn' && raffle.drawnAt ? (
                <p className="mt-1 text-[15px] font-bold">{formatDateTime(raffle.drawnAt)}</p>
              ) : (
                <Countdown target={raffle.deadline} variant="segments" className="mt-2" />
              )}
              <p className="mt-2 text-[12px] text-haze">
                Deadline: {formatDateTime(raffle.deadline)}.{' '}
                {drawRuleText(
                  {
                    prizeName: raffle.prizeName,
                    entriesTarget: raffle.entriesTarget,
                    mode: raffle.guard?.mode ?? 'classic',
                    threshold: raffle.guard?.threshold ?? null,
                    fallback: raffle.guard?.fallback ?? 'refund',
                    sellOutDelayMinutes: raffle.guard?.sellOutDelayMinutes,
                    drawsAnyway: raffle.guard?.drawsAnyway,
                  },
                  minEntriesToDraw(raffle.guard && !raffle.guard.drawsAnyway ? 1 : raffle.winners.length),
                )}
              </p>
            </section>

            <section className="rounded-card bg-white/5 p-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-[13px] font-semibold text-mist">
                  <Users size={14} /> Entry pool
                </div>
                <p className="text-[13px] font-semibold text-mist">
                  <span className="nums text-cloud">{formatInt(raffle.entriesCount)}</span> / {formatInt(raffle.entriesTarget)}
                </p>
              </div>
              <ProgressBar value={raffle.entriesCount / raffle.entriesTarget} className="mt-2" height={8} />
              {raffle.guard && !raffle.guard.drawsAnyway && raffle.guard.mode === 'dated' && raffle.guard.threshold < raffle.entriesTarget && (
                <p className="mt-2 text-[12px] text-mist">
                  {raffle.entriesCount >= raffle.guard.threshold ? (
                    <span className="font-bold text-mint">Prizes unlocked: {formatInt(raffle.guard.threshold)} entries reached.</span>
                  ) : (
                    <>
                      The prizes unlock at <span className="nums font-bold text-cloud">{formatInt(raffle.guard.threshold)}</span> entries:{' '}
                      <span className="nums font-bold text-cloud">{formatInt(raffle.guard.threshold - raffle.entriesCount)}</span> to go.
                    </>
                  )}
                </p>
              )}
              {raffle.guard && (
                <p className="mt-1 text-[12px] text-haze">
                  One player may hold up to {formatInt(raffle.guard.maxPerPlayer)} entries.
                  {raffle.guard.drawsAnyway
                    ? ' The prizes are drawn whatever sells.'
                    : raffle.guard.fallback !== 'refund' && ` If it falls short: ${FALLBACK_LABEL[raffle.guard.fallback].toLowerCase()}.`}
                </p>
              )}
              <div className="mt-3 grid grid-cols-2 gap-3 text-[13px]">
                <div>
                  <p className="text-mist">Pool target</p>
                  <p className="nums font-bold">{formatRaffs(raffle.entriesTarget * raffle.entryPriceRaffs)}</p>
                </div>
                <div>
                  <p className="text-mist">Entry price</p>
                  <p className="flex items-center gap-1 font-bold">
                    <RaffsCoin size={14} /> <span className="nums">{formatInt(cost ?? 0)}</span>
                  </p>
                </div>
              </div>
            </section>

            <section>
              <h4 className="flex items-center gap-2 text-[15px] font-bold">
                <Trophy size={16} className="text-sun" />{' '}
                {raffle.outcome === 'consolation' ? 'Consolation winners' : raffle.winners.length === 1 ? 'The prize' : winnersLabel(raffle.winners.length)}
              </h4>
              {raffle.outcome === 'consolation' && raffle.guard && (
                <p className="mt-1 text-[12px] text-mist">
                  {formatInt(raffle.entriesCount)} of the {formatInt(raffle.guard.threshold)} entries needed were sold, so the {raffle.prizeName} was not unlocked. These entrants won instead.
                </p>
              )}
              <div className="mt-2">
                {status === 'drawing' || status === 'drawn' ? (
                  <DrawReveal key={raffle.id} raffle={raffle} />
                ) : (
                  <ol className="flex flex-col gap-2">
                    {raffle.winners.map((w) => (
                      <li key={w.position} className="flex items-center gap-3 rounded-2xl bg-white/5 p-3">
                        <span className={cn('flex h-9 min-w-9 shrink-0 items-center justify-center rounded-xl px-1.5 font-display text-[13px] font-extrabold', medalClass(w.position))}>
                          {prizeLabel(w.position, raffle.winners.length)}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[15px] font-bold">{w.prizeItem}</p>
                          <p className="text-[12px] text-mist">Winner: {w.username ? `@${w.username}` : 'TBD at the draw'}</p>
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </section>

            <section>
              <h4 className="flex items-center gap-2 text-[15px] font-bold">
                <Ticket size={16} className="text-mint" /> My entries in this raffle
              </h4>
              {myEntries.length === 0 ? (
                <p className="mt-2 rounded-2xl bg-white/5 p-3 text-[13px] text-mist">
                  {live ? 'None yet. Your first ticket is one tap away.' : 'You did not enter this one.'}
                </p>
              ) : (
                <ul className="mt-2 flex flex-col gap-2">
                  {myEntries.map((e) => (
                    <li key={e.id} className="flex items-center justify-between rounded-2xl bg-white/5 p-3 text-[13px]">
                      <span className="font-bold">
                        {e.qty} {e.qty === 1 ? 'ticket' : 'tickets'}
                      </span>
                      <span className="text-mist">{formatRelative(e.createdAt, now)}</span>
                      <span className="flex items-center gap-1 font-bold">
                        <RaffsCoin size={13} /> <span className="nums">{formatInt(e.raffsSpent)}</span>
                      </span>
                    </li>
                  ))}
                  <li className="px-1 text-[12px] text-haze">
                    {myTickets} {myTickets === 1 ? 'ticket' : 'tickets'} in total
                  </li>
                </ul>
              )}
            </section>

            {entryRules.length > 0 && status !== 'drawn' && <RuleChecklist title="Who can enter" icon={<ListChecks size={16} className="text-electric-2" />} rules={entryRules} stats={ruleStats} />}
            {winRules.length > 0 && status !== 'drawn' && (
              <RuleChecklist
                title="Who can win"
                icon={<Trophy size={16} className="text-electric-2" />}
                rules={winRules}
                stats={ruleStats}
                note="Checked at the draw. A winning ticket whose owner does not meet these is passed over for the next ticket, so meet them before the draw to be able to win."
              />
            )}

            <section>
              <h4 className="flex items-center gap-2 text-[15px] font-bold">
                <ShieldCheck size={16} className="text-electric-2" /> Rules for this draw
              </h4>
              <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-5 text-[13px] leading-5 text-mist">
                {raffle.rules.map((rule) => (
                  <li key={rule}>{rule}</li>
                ))}
              </ul>
            </section>

            {raffle.seedCommitment && <DrawProof raffle={raffle} />}
          </div>
        )}
        {raffle && live && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-ink-2 via-ink-2/95 to-transparent px-5 pb-5 pt-8" style={{ paddingBottom: 'calc(var(--safe-bottom) + 16px)' }}>
            {eligible.ok ? (
              <>
                {forWhom && <p className="mb-2 text-center text-[12px] font-bold text-sun">{forWhom}</p>}
                <BouncyButton size="lg" block pulse className="pointer-events-auto" onClick={() => setEntering(true)} icon={<Ticket size={18} />}>
                  {cost !== null ? `Enter for ${formatInt(cost)} Raffs` : 'Enter raffle'}
                </BouncyButton>
              </>
            ) : (
              <p className="pointer-events-auto rounded-2xl bg-white/10 px-4 py-3 text-center text-[13px] font-semibold leading-5 text-cloud">{eligible.text}</p>
            )}
          </div>
        )}
      </Sheet>
      <EnterRaffleSheet raffle={raffle} open={showEnter} onClose={closeEnter} />
    </>
  )
}
