/**
 * The top-up reconcile pass (spec 2 and 8.2.7): what makes top-up work with
 * no webhook at all.
 *
 *   1. verify, through settle, up to 20 orders that have been pending for over
 *      60 s and were not checked in the last 30 s: orders past their 24 hours
 *      that have not had their last check yet first, then the oldest check first
 *   2. mark abandoned every order pending for 24 h whose last check came after
 *      its 24th hour and got a real answer from Paystack about the payment:
 *      a transaction status, or 400/404 (no such payment). An error that says
 *      nothing about the payment (no answer, 5xx, 429, 401/403 after a key was
 *      rolled, an answer we cannot read) never closes an order: abandoned means
 *      "24 h without payment" and that needs Paystack to have said so.
 *   3. Without Paystack set up nothing is checked and nothing is abandoned: the
 *      orders wait, and are checked once a key is back. An order still pending
 *      after 7 days with Paystack set up is closed anyway, so orders Paystack
 *      keeps failing on cannot fill every batch for ever; if it was paid on
 *      time after all, settle still credits it on its own terms (settle.ts).
 *
 * No money logic lives here: settle() decides everything. services/worker.ts
 * runs reconcileOnce every 60 s under the advisory lock
 * LOCK_KEYS.paymentReconcile; tests call it directly.
 *
 * That lock is a transaction holding one pooled connection for the whole pass,
 * and each verify may wait 15 s for Paystack. So a pass starts no new verify
 * after RECONCILE_BUDGET_MS of wall time: when Paystack is slow the lock is
 * held for about 45 s at most, not 20 x 15 s; the rest ('deferred') wait for
 * the next pass a minute later.
 */
import { and, asc, eq, isNull, lt, or, sql } from 'drizzle-orm'
import type { AppContext } from '../../context'
import { paymentOrders } from '../../db/schema'
import { settle } from './settle'
import { paystackFor } from './terms'

export type ReconcileCounts = Record<string, number>

export const RECONCILE_BATCH = 20
/** An order this young is left to the player's own poll */
export const RECONCILE_MIN_AGE_MS = 60_000
/** Not re-checked sooner than this (the status poll may have just done it) */
export const RECONCILE_RECHECK_MS = 30_000
export const ABANDON_AFTER_MS = 24 * 3_600_000
/** Wall time after which a pass starts no new verify (see above) */
export const RECONCILE_BUDGET_MS = 30_000
/** Closed with or without an answer, Paystack set up: see 3 above */
export const ABANDON_ANYWAY_AFTER_MS = 7 * 24 * 3_600_000

/**
 * last_verify_status values that are Paystack's answer about the payment
 * (settle.ts verifyErrorStatus writes failures as 'error:<kind>[:<http status>]')
 */
const ANSWERED_ABOUT_PAYMENT = sql`(${paymentOrders.lastVerifyStatus} not like 'error:%' or ${paymentOrders.lastVerifyStatus} in ('error:rejected:400', 'error:rejected:404'))`

export async function reconcileOnce(ctx: AppContext, opts: { budgetMs?: number } = {}): Promise<ReconcileCounts> {
  // Real elapsed time, not ctx.now(): the budget is about how long the lock connection is held
  const started = performance.now()
  const budgetMs = opts.budgetMs ?? RECONCILE_BUDGET_MS
  const counts: ReconcileCounts = {}
  const add = (k: string) => {
    counts[k] = (counts[k] ?? 0) + 1
  }
  const now = ctx.now()
  const overdue = new Date(now - ABANDON_AFTER_MS)
  const configured = (await paystackFor(ctx)) !== null

  if (configured) {
    const due = await ctx.db
      .select({ reference: paymentOrders.reference })
      .from(paymentOrders)
      .where(
        and(
          eq(paymentOrders.status, 'pending'),
          lt(paymentOrders.createdAt, new Date(now - RECONCILE_MIN_AGE_MS)),
          or(isNull(paymentOrders.lastCheckedAt), lt(paymentOrders.lastCheckedAt, new Date(now - RECONCILE_RECHECK_MS))),
        ),
      )
      // Only an order still owed its last check jumps the queue; once checked after hour 24 it waits its turn
      .orderBy(
        sql`(${paymentOrders.createdAt} < ${overdue.toISOString()}::timestamptz and (${paymentOrders.lastCheckedAt} is null or ${paymentOrders.lastCheckedAt} < ${paymentOrders.createdAt} + interval '24 hours')) desc`,
        sql`${paymentOrders.lastCheckedAt} asc nulls first`,
        asc(paymentOrders.createdAt),
      )
      .limit(RECONCILE_BATCH)
    for (const [i, order] of due.entries()) {
      if (performance.now() - started >= budgetMs) {
        counts.deferred = due.length - i
        break
      }
      const outcome = await settle(ctx, order.reference, 'reconcile')
      add(outcome)
      // Paystack was switched off mid-pass: the rest wait for the next one
      if (outcome === 'not_configured') break
    }
  }

  // Nothing can be checked, so nothing is closed
  if (!configured) return counts

  const abandoned = await ctx.db
    .update(paymentOrders)
    .set({ status: 'abandoned', updatedAt: new Date(now) })
    .where(
      and(
        eq(paymentOrders.status, 'pending'),
        lt(paymentOrders.createdAt, overdue),
        or(
          sql`${paymentOrders.lastCheckedAt} >= ${paymentOrders.createdAt} + interval '24 hours' and ${ANSWERED_ABOUT_PAYMENT}`,
          lt(paymentOrders.createdAt, new Date(now - ABANDON_ANYWAY_AFTER_MS)),
        ),
      ),
    )
    .returning({ id: paymentOrders.id })
  if (abandoned.length) counts.abandoned = abandoned.length
  return counts
}
