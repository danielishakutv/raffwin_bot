/**
 * Settings > Money guard (super admins change it): the margin, delivery
 * budget, payment fee, free-Raffs floor, per-player cap and smallest reward
 * that every new raffle is checked against. A live raffle keeps the numbers
 * it was published with.
 */
import { useEffect, useState } from 'react'
import { guardRates } from '@raffwin/shared'
import type { GuardSettingsBody } from '@raffwin/shared/admin-schemas'
import type { AdminGuard } from '@raffwin/shared/admin-types'
import { adminCall } from '../adminSession'
import { naira, useAction, useLoad } from '../hooks'
import { Button, Card, Err, Field, KeyValues, Loading, TextInput } from '../ui'
import { Equiv } from '../Equiv'

type Form = Record<'margin' | 'delivery' | 'percent' | 'flat' | 'waived' | 'cap' | 'extra' | 'free' | 'share' | 'minReward' | 'delay', string>

const toForm = (s: GuardSettingsBody): Form => ({
  margin: String(s.marginPct),
  delivery: String(s.deliveryNaira),
  percent: String(s.fee.percent),
  flat: String(s.fee.flatNaira),
  waived: String(s.fee.flatWaivedUnderNaira),
  cap: String(s.fee.capNaira),
  extra: String(s.fee.extraNaira),
  free: String(s.freeFloorPct),
  share: String(s.playerSharePct),
  minReward: String(s.minRewardNaira),
  delay: String(s.sellOutDelayMinutes),
})

const toBody = (f: Form): GuardSettingsBody => ({
  marginPct: Number(f.margin),
  deliveryNaira: Number(f.delivery),
  fee: { percent: Number(f.percent), flatNaira: Number(f.flat), flatWaivedUnderNaira: Number(f.waived), capNaira: Number(f.cap), extraNaira: Number(f.extra) },
  freeFloorPct: Number(f.free),
  playerSharePct: Number(f.share),
  minRewardNaira: Number(f.minReward),
  sellOutDelayMinutes: Number(f.delay),
})

const FIELDS: [keyof Form, string, string][] = [
  ['margin', 'Margin (%)', 'Profit on top of prize and delivery cost'],
  ['delivery', 'Delivery per physical prize (₦)', 'Default for new raffles'],
  ['percent', 'Payment fee (%)', 'Paystack: 1.5'],
  ['flat', 'Payment fee, flat (₦)', 'Paystack: 100'],
  ['waived', 'Flat part waived under (₦)', 'Paystack: 2,500'],
  ['cap', 'Payment fee cap (₦)', 'Paystack: 2,000'],
  ['extra', 'Extra per payment (₦)', 'Added on top: 50'],
  ['free', 'Free Raffs, at least (%)', 'Used when the measured share is lower'],
  ['share', 'Most one player may hold (%)', 'Of the entries that unlock the prizes'],
  ['minReward', 'Smallest airtime or data reward (₦)', 'Smaller shares are not drawn'],
  ['delay', 'Sell-out raffles: draw after (minutes)', 'From the moment the last entry sells. 5 by default, up to 1440 (24 hours)'],
]

export function MoneyGuard({ superAdmin, onDone }: { superAdmin: boolean; onDone: (msg: string) => void }) {
  const { data, error, setData } = useLoad<AdminGuard>('/guard')
  const [form, setForm] = useState<Form | null>(null)
  const action = useAction()
  useEffect(() => {
    if (data) setForm(toForm(data.settings))
  }, [data])

  if (error) return <Err message={error} />
  if (!data || !form) return <Loading rows={2} />
  const p = data.params
  const r = guardRates(p)
  const save = () =>
    void action.run(() => adminCall<AdminGuard>('PUT', '/guard', toBody(form))).then((g) => {
      if (!g) return
      setData(g)
      onDone('Money guard saved. New raffles are checked against it; live ones keep their own numbers.')
    })

  return (
    <Card title="Money guard" subtitle="A raffle can only be published when the entries it waits for pay for its prizes, their delivery and this margin.">
      <div className="grid gap-3 sm:grid-cols-2">
        {FIELDS.map(([k, label, hint]) => (
          <Field key={k} label={label} hint={hint}>
            <TextInput inputMode="decimal" value={form[k]} disabled={!superAdmin} onChange={(e) => setForm({ ...form, [k]: e.target.value.replace(/[^0-9.]/g, '') })} />
            {label.endsWith('(₦)') && <Equiv naira={form[k]} />}
          </Field>
        ))}
      </div>
      <div className="mt-4 rounded-lg bg-neutral-50 p-3">
        <p className="mb-1 text-[12px] font-bold uppercase tracking-wide text-neutral-600">What it works with now</p>
        <KeyValues
          rows={[
            ['A Raff counts as', `₦${r.floorNairaPerRaff.toFixed(2)} (base ₦${p.baseNairaPerRaff.toFixed(2)}, less ${p.moveMaxPct}% and a ${p.maxBonusPct}% bonus)`],
            ['Payment fee', `${r.feePct.toFixed(1)}% on ${p.typicalPurchaseMeasured ? 'the average purchase' : 'the smallest package'} of ${naira(p.typicalPurchaseNaira)}`],
            ['Referrals', `${p.referralPct}%`],
            ['Free Raffs', `${r.freePct.toFixed(1)}% (${p.freeShareMeasuredPct === null ? 'nothing measured yet' : `${p.freeShareMeasuredPct}% measured over 90 days`})`],
            ['Kept from each Raff spent', `₦${(r.floorNairaPerRaff * r.keptShare).toFixed(2)}`, 'strong'],
          ]}
        />
      </div>
      {superAdmin ? (
        <Button variant="solid" className="mt-4" busy={action.busy} onClick={save}>
          Save money guard
        </Button>
      ) : (
        <p className="mt-3 text-[12px] text-neutral-600">Only a super admin can change these.</p>
      )}
      <Err message={action.error} />
    </Card>
  )
}
