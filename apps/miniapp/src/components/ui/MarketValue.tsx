import { useAppStore } from '@/store/useAppStore'
import { formatNaira, formatRaffs } from '@/services/format'
import { isRateValid } from '@/services/rates'
import { cn } from './cn'
import { RaffsCoin } from './RaffsCoin'

/**
 * What the prize is worth, in naira and in Raffs at this hour's rate, so a
 * player sees what they could win in both. The Raffs line is left out while
 * there is no valid rate (the Home and Wallet rate chips say why), never a
 * stale figure.
 */
export function MarketValue({ naira, className, compact = false }: { naira: number; className?: string; compact?: boolean }) {
  const quote = useAppStore((s) => s.rate)
  const status = useAppStore((s) => s.rateStatus)
  const raffs = status === 'ready' && quote && isRateValid(quote, Date.now()) && quote.nairaPerRaff > 0 ? Math.round(naira / quote.nairaPerRaff) : null

  if (compact) {
    return (
      <p className={cn('nums', className)}>
        Market value {formatNaira(naira)}
        {raffs !== null && <> · ≈ {formatRaffs(raffs)}</>}
      </p>
    )
  }
  return (
    <div className={cn('text-white', className)}>
      <p className="text-[13px] font-bold">
        Market value <span className="nums">{formatNaira(naira)}</span>
      </p>
      {raffs !== null && (
        <p className="mt-1 inline-flex flex-wrap items-center gap-x-1.5 rounded-pill bg-ink/35 px-2.5 py-0.5 text-[12.5px] font-bold">
          <RaffsCoin size={13} />
          <span className="nums">≈ {formatRaffs(raffs)}</span>
          <span className="font-semibold text-white/75">at this hour&apos;s rate</span>
        </p>
      )}
    </div>
  )
}
