/**
 * The money guard in the raffle editor (owner, 10 Dec): how the raffle draws,
 * what happens if it falls short, and the live sums that say whether it can
 * be published, in Raffs and in naira. The server checks the same sums again
 * when it is published (@raffwin/shared guard.ts).
 */
import {
  consolationPool,
  FALLBACK_LABEL,
  FALLBACKS,
  maxEntriesPerPlayer,
  MODE_LABEL,
  minutesText,
  promoLoss,
  type Fallback,
  type GuardParams,
  type RafflePlan,
} from '@raffwin/shared'
import type { AdminRaffle } from '@raffwin/shared/admin-types'
import { digits, fmt, naira } from '../hooks'
import { Button, Field, KeyValues, Notice, Segmented, Select, TextInput } from '../ui'
import type { RaffleDraft } from './draft'
import { both, useGuardCheck } from './guardCheck'
import { Equiv } from '../Equiv'

interface GuardPanelProps {
  draft: RaffleDraft
  set: <K extends keyof RaffleDraft>(k: K, v: RaffleDraft[K]) => void
  params: GuardParams | null
  problems: Record<string, string>
}

const pct = (n: number) => `${Math.round(n * 10) / 10}%`

export function GuardPanel({ draft, set, params, problems }: GuardPanelProps) {
  const check = useGuardCheck(draft, params)
  if (!params || !check) return <p className="text-[13px] text-neutral-600">Loading the guard's numbers...</p>
  const { g, price, threshold, problem, warning } = check
  const npr = params.baseNairaPerRaff
  const target = g.targetEntries
  const profitAtThreshold = threshold * g.netPerEntryNaira - g.costNaira
  const half = Math.max(0, Math.floor(threshold / 2))

  return (
    <div className="grid gap-4">
      <Field label="When it draws">
        <Segmented
          value={draft.mode}
          onChange={(v) => set('mode', v)}
          options={[
            { value: 'sell_out', label: MODE_LABEL.sell_out },
            { value: 'dated', label: MODE_LABEL.dated },
          ]}
        />
        <p className="mt-1.5 text-[12px] text-neutral-600">
          {draft.mode === 'sell_out'
            ? `The prizes are drawn ${minutesText(params.sellOutDelayMinutes)} after the last entry on sale is sold (Settings > Money guard). The draw date is the last day: if it has not sold out by then, the plan below applies.`
            : 'The prizes are drawn on the draw date if enough entries were sold. If not, the plan below applies.'}
        </p>
      </Field>

      <div className="grid gap-3 sm:grid-cols-2">
        {draft.mode === 'dated' && (
          <Field
            label="Entries that unlock the prizes"
            error={problems.threshold}
            hint={target ? `Empty = the guard's target, ${fmt(target)}. You may set more, never fewer.` : 'Empty = the guard\'s target.'}
          >
            <TextInput inputMode="numeric" value={draft.threshold} placeholder={target ? String(target) : ''} onChange={(e) => set('threshold', digits(e.target.value))} />
          </Field>
        )}
        <Field label="If it falls short by the draw date" hint="With fewer than 5 entries, everyone is always refunded.">
          <Select value={draft.fallback} onChange={(e) => set('fallback', e.target.value as Fallback)}>
            {FALLBACKS.map((f) => (
              <option key={f} value={f}>
                {FALLBACK_LABEL[f]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Delivery per physical prize (₦)" error={problems.deliveryNaira} hint={`Within Adamawa about ₦${fmt(params.defaultDeliveryNaira)}. Further away costs more.`}>
          <TextInput inputMode="numeric" value={draft.deliveryNaira} onChange={(e) => set('deliveryNaira', digits(e.target.value))} />
          <Equiv naira={draft.deliveryNaira} />
        </Field>
      </div>

      <div className="rounded-lg border border-black/15 bg-neutral-50 p-3">
        <p className="mb-1 text-[12px] font-bold uppercase tracking-wide text-neutral-600">The sums</p>
        <KeyValues
          rows={[
            ['Prizes', both(g.prizeCostNaira, npr)],
            ['Delivery', both(g.deliveryNaira, npr)],
            ['Cost', both(g.costNaira, npr), 'strong'],
            [`Cost with your ${params.marginPct}% margin`, both(g.costNaira * (1 + params.marginPct / 100), npr)],
            [
              'One entry',
              <span key="e">
                {fmt(price)} Raffs = {naira(price * npr)} at the base price
                <br />
                <span className="text-neutral-600">you keep at least {naira(g.netPerEntryNaira)}</span>
              </span>,
            ],
            ['Break-even', g.breakEvenEntries ? `${fmt(g.breakEvenEntries)} entries (${fmt(g.breakEvenEntries * price)} Raffs)` : '-'],
            ['Target with margin', target ? `${fmt(target)} entries (${fmt(target * price)} Raffs)` : '-', 'strong'],
            ['Prizes unlock at', threshold ? `${fmt(threshold)} entries (${fmt(threshold * price)} Raffs)` : '-', 'total'],
            ['Most one player may hold', threshold ? `${fmt(maxEntriesPerPlayer(threshold, params.maxPlayerSharePct))} entries (${params.maxPlayerSharePct}%)` : '-'],
            [
              draft.fallback === 'refund' ? 'If half sells' : `If only half sells (${fmt(half)})`,
              draft.fallback === 'refund'
                ? 'everyone is refunded'
                : `up to 3 players share ${both(consolationPool({ netPerEntryNaira: g.netPerEntryNaira, marginPct: params.marginPct }, half), npr)}`,
            ],
          ]}
        />
        <details className="mt-2 text-[12px] text-neutral-600">
          <summary className="cursor-pointer font-semibold text-black">How "you keep" is worked out</summary>
          <ul className="mt-1.5 list-disc space-y-1 pl-5">
            <li>
              A Raff is counted at ₦{g.rates.floorNairaPerRaff.toFixed(2)}, the lowest the sales site can sell it for: base ₦{npr.toFixed(2)}, less the
              biggest hourly drop ({params.moveMaxPct}%), spread over the biggest package bonus ({params.maxBonusPct}%).
            </li>
            <li>
              Payment fee {pct(g.rates.feePct)}: Paystack plus ₦{params.fee.extraNaira} on a {params.typicalPurchaseMeasured ? 'typical' : 'smallest-package'} purchase of {naira(params.typicalPurchaseNaira)}.
            </li>
            <li>Referrals {pct(g.rates.referralPct)} of every entry.</li>
            <li>
              Free Raffs {pct(g.rates.freePct)} (offers, streaks, admin credits): {params.freeShareMeasuredPct === null ? 'nothing measured yet' : `${pct(params.freeShareMeasuredPct)} measured over 90 days`}, never below {params.freeShareFloorPct}%.
            </li>
          </ul>
        </details>
      </div>

      {problem ? (
        <Notice tone="error">{problem} It can be saved as a draft, but not published.</Notice>
      ) : warning ? (
        <Notice>
          <b>Below the target, so it would run at a loss or below your margin.</b> {warning.text} A super admin can still publish it as a promotion: the prizes
          are then drawn whatever sells (with only {fmt(warning.worstEntries)} entries it would lose about {naira(warning.worstLoss)}), and any loss is recorded as
          marketing cost in Finance.
          {target && (
            <span className="mt-2 block">
              <Button size="sm" variant="solid" onClick={() => (draft.mode === 'sell_out' ? set('entriesTarget', String(target)) : (set('threshold', ''), Number(draft.entriesTarget) < target && set('entriesTarget', String(target))))}>
                Use {fmt(target)} entries instead
              </Button>
            </span>
          )}
        </Notice>
      ) : (
        <Notice tone="success">
          Safe to publish. If {fmt(threshold)} entries sell, about {naira(Math.max(0, profitAtThreshold))} is left after prizes and delivery.
        </Notice>
      )}
    </div>
  )
}

/** A live or finished raffle: the plan it opened with, which never changes */
export function LockedPlan({ raffle }: { raffle: AdminRaffle }) {
  const plan = raffle.plan as RafflePlan
  const npr = plan.baseNairaPerRaff
  const sold = raffle.entriesCount
  const outcome = raffle.outcome
  return (
    <div className="grid gap-3">
      <KeyValues
        rows={[
          ['When it draws', MODE_LABEL[plan.mode]],
          ['If it falls short', FALLBACK_LABEL[plan.fallback]],
          ['Prizes unlock at', `${fmt(plan.threshold)} entries (${fmt(plan.threshold * raffle.entryPriceRaffs)} Raffs)`, 'strong'],
          ['Sold so far', `${fmt(sold)} entries (${fmt(sold * raffle.entryPriceRaffs)} Raffs, ${naira(sold * raffle.entryPriceRaffs * npr)} at the base price)`],
          ['Cost (prizes and delivery)', both(plan.costNaira, npr)],
          ['Break-even', `${fmt(plan.breakEvenEntries)} entries`],
          ['Kept per entry, at least', naira(plan.netPerEntryNaira)],
          ['Margin', `${plan.marginPct}%`],
          ['Most one player may hold', `${fmt(plan.maxPerPlayer)} entries`],
          ...(plan.fallback !== 'refund' && sold < plan.threshold && !outcome
            ? ([['Consolation pool now', both(consolationPool(plan, sold), npr)]] as [string, string][])
            : []),
        ]}
      />
      {outcome?.type === 'consolation' && (
        <Notice>
          Not unlocked: {fmt(outcome.sold)} of {fmt(outcome.threshold)} entries sold. A consolation draw gave {outcome.shape} {outcome.shape === 1 ? 'player' : 'players'} {naira(outcome.rewardsNaira)} of a{' '}
          {naira(outcome.poolNaira)} pool.
        </Notice>
      )}
      {plan.promo && (
        <Notice>
          <b>Promotion</b>: the prizes are drawn whatever sells (at least 5 entries). Approved {new Date(plan.promo.at).toLocaleString('en-NG')}: "{plan.promo.reason}".
          {!outcome && ` At today's ${fmt(sold)} entries it would lose about ${naira(promoLoss(plan, sold, raffle.entryPriceRaffs).lossNaira)}, recorded as marketing cost when drawn.`}
        </Notice>
      )}
      {outcome?.type === 'prizes' && (
        <Notice tone="success">
          {plan.promo ? 'Drawn as a promotion' : 'Unlocked'}: {fmt(outcome.sold)} entries sold, the prizes were drawn.
          {outcome.marketingNaira ? ` Recorded as marketing cost: ${naira(outcome.marketingNaira)}.` : ''}
        </Notice>
      )}
      <p className="text-[12px] text-neutral-600">Locked when it was published on {new Date(plan.lockedAt).toLocaleString('en-NG')}; players were shown these rules.</p>
    </div>
  )
}
