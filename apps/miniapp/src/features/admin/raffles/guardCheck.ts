/** The money guard's sums for the raffle form, shared by the editor and its guard panel */
import { useMemo } from 'react'
import { evaluateGuard, type GuardParams } from '@raffwin/shared'
import { fmt, naira } from '../hooks'
import { bodyFromDraft, type RaffleDraft } from './draft'

/** "₦12,500 (1,250 Raffs)" at the base price */
export function both(n: number, nairaPerRaff: number): string {
  return `${naira(n)} (${fmt(Math.round(n / nairaPerRaff))} Raffs)`
}

/** What the guard says about the form as it stands */
export function useGuardCheck(draft: RaffleDraft, params: GuardParams | null) {
  return useMemo(() => {
    if (!params) return null
    const body = bodyFromDraft(draft)
    const price = Number.isFinite(body.entryPriceRaffs) ? body.entryPriceRaffs : 0
    const prizes = body.prizes.map((p) => ({
      prizeType: p.prizeType,
      raffsValue: Number.isFinite(p.raffsValue) ? p.raffsValue : 0,
      costNaira: Number.isFinite(p.costNaira) ? p.costNaira : 0,
    }))
    const g = evaluateGuard(params, { entryPriceRaffs: price, deliveryNaira: Number.isFinite(body.deliveryNaira) ? body.deliveryNaira : 0, prizes })
    const onSale = Number.isFinite(body.entriesTarget) ? body.entriesTarget : 0
    const threshold = draft.mode === 'sell_out' ? onSale : (body.threshold ?? g.targetEntries ?? 0)
    let problem: string | null = null
    if (g.missingCosts.length) problem = `Enter what the ${g.missingCosts.length === 1 ? `prize in place ${g.missingCosts[0]}` : `prizes in places ${g.missingCosts.join(', ')}`} costs to buy.`
    else if (!g.targetEntries) problem = 'Set an entry price: an entry that brings in nothing can never pay for a prize.'
    else if (threshold < g.targetEntries) problem = `${fmt(threshold)} entries do not cover the prizes, delivery and your ${params.marginPct}% margin. It needs at least ${fmt(g.targetEntries)}.`
    else if (draft.mode === 'dated' && onSale < threshold) problem = `Put at least ${fmt(threshold)} entries on sale: the prizes unlock at ${fmt(threshold)}.`
    return { g, price, threshold, onSale, problem }
  }, [draft, params])
}

