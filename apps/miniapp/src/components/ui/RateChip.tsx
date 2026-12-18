import { AlertCircle, RefreshCw } from 'lucide-react'
import { cn } from './cn'
import { RaffsCoin } from './RaffsCoin'
import { useRate } from '@/hooks/useRate'
import { formatRateValue } from '@/services/format'

/** "in 24 min", not "23:59", which reads like a time of day */
function untilNext(ms: number): string {
  const minutes = Math.ceil(ms / 60_000)
  return minutes <= 1 ? 'in under a minute' : `in ${minutes} min`
}

/**
 * This hour's Naira value of one Raff, with the time until the next rate.
 * The rate moves every clock hour within the admin's range (Settings > Rate
 * and sales). Information only: buying Raffs has its own screen (Add Raffs), so this
 * never links anywhere.
 *
 * Three honest states: the rate; "Updating rate" while a new hour's rate is
 * fetched; "Rate unavailable" when it could not be fetched (retried after a
 * pause). Never a stale number.
 */
export function RateChip({ className, tone = 'surface' }: { className?: string; tone?: 'surface' | 'brand' }) {
  const { quote, valid, remainingMs, status } = useRate()
  const onBrand = tone === 'brand'
  return (
    <div
      className={cn(
        'inline-flex min-h-8 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-pill border px-3 py-1 text-[12.5px] font-bold',
        onBrand ? 'border-white/25 bg-white/15 text-white' : valid ? 'border-sun/30 bg-sun/10 text-sun' : 'border-white/15 bg-white/8 text-mist',
        className,
      )}
      aria-live="polite"
    >
      {valid && quote ? (
        <>
          <span className="flex items-center gap-1.5">
            <RaffsCoin size={14} />
            <span className="nums">1 Raff = {formatRateValue(quote.nairaPerRaff)}</span>
          </span>
          <span className={cn('nums font-semibold', onBrand ? 'text-white/75' : 'text-mist')}>
            this hour · new rate {untilNext(remainingMs)}
          </span>
        </>
      ) : status === 'error' ? (
        <span className="flex items-center gap-1.5">
          <AlertCircle size={13} />
          Rate unavailable right now, trying again
        </span>
      ) : (
        <span className="flex items-center gap-1.5">
          <RefreshCw size={13} className="animate-spin" />
          Updating rate
        </span>
      )}
    </div>
  )
}
