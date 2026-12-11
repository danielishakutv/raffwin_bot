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
