/**
 * The other unit under a money field: naira under Raffs, Raffs under naira,
 * at this hour's rate and at the base, so a figure is never typed blind.
 */
import { cn } from '@/components/ui/cn'
import { useAdminRate } from './rate'

const ngn = (n: number) => `₦${n.toLocaleString('en-NG', { maximumFractionDigits: n < 100 ? 2 : 0 })}`
const rf = (n: number) => `${n.toLocaleString('en-NG', { maximumFractionDigits: n < 10 ? 2 : 0 })} ${n === 1 ? 'Raff' : 'Raffs'}`

/** Give raffs or naira: a number, or the field's text as typed */
export function Equiv({ raffs, naira, className, label }: { raffs?: number | string; naira?: number | string; className?: string; label?: string }) {
  const { rate, error } = useAdminRate()
  const from = raffs !== undefined ? 'raffs' : 'naira'
  const value = Number(raffs ?? naira)
  if (!Number.isFinite(value) || value <= 0 || (raffs === '' || naira === '')) return null
  if (!rate) {
    return <span className={cn('block text-[11.5px] text-neutral-500', className)}>{error ? `Naira and Raffs side by side need the rate: ${error}` : 'Loading the rate...'}</span>
  }
  const now = from === 'raffs' ? ngn(value * rate.nairaPerRaff) : rf(value / rate.nairaPerRaff)
  const base = from === 'raffs' ? ngn(value * rate.baseNairaPerRaff) : rf(value / rate.baseNairaPerRaff)
  return (
    <span className={cn('nums block text-[11.5px] leading-snug text-neutral-600', className)}>
      {label ? `${label} ` : '= '}
      <b className="font-semibold text-black">{now}</b> this hour (₦{rate.nairaPerRaff.toFixed(2)} a Raff) · <b className="font-semibold text-black">{base}</b> at base (₦
      {rate.baseNairaPerRaff.toFixed(2)})
    </span>
  )
}

/**
 * A Raffs amount being typed, with its value in naira shown large: the live
 * rate before anything is typed, then what the amount is worth this hour and
 * at the base. Negative amounts read as a debit.
 */
export function RaffsValue({ text, className }: { text: string; className?: string }) {
  const { rate, error } = useAdminRate()
  const n = Number(text.trim())
  const typed = text.trim() !== '' && Number.isFinite(n) && n !== 0
  const box = cn('nums mt-2 rounded-lg border border-black/10 bg-neutral-50 px-3 py-2.5', className)
  if (!rate) {
    return <div className={cn(box, 'text-[12px] text-neutral-600')}>{error ? `The rate did not load: ${error}` : 'Loading the live rate...'}</div>
  }
  const rateLine = (
    <p className="text-[11.5px] leading-snug text-neutral-600">
      Live rate: 1 Raff = <b className="font-semibold text-black">₦{rate.nairaPerRaff.toFixed(2)}</b> this hour · ₦{rate.baseNairaPerRaff.toFixed(2)} at base
    </p>
  )
  if (!typed) {
    return (
      <div className={box}>
        {rateLine}
        <p className="mt-0.5 text-[11.5px] text-neutral-500">Type the Raffs to see their value in naira.</p>
      </div>
    )
  }
  const raffs = Math.abs(n)
  return (
    <div className={box}>
      <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-neutral-600">{n < 0 ? `Debit of ${rf(raffs)}, worth` : `Credit of ${rf(raffs)}, worth`}</p>
      <p className="mt-0.5 text-[22px] font-extrabold leading-tight tracking-tight">{ngn(raffs * rate.nairaPerRaff)}</p>
      <p className="text-[12px] text-neutral-700">
        {ngn(raffs * rate.baseNairaPerRaff)} at the base rate
      </p>
      <div className="mt-1.5 border-t border-black/10 pt-1.5">{rateLine}</div>
    </div>
  )
}
