/**
 * Settle: the single place where money paid in the app becomes Raffs
 * (spec 2, 8.2.2 and 8.2.4). The webhook, the player's status poll, the
 * reconcile loop and an admin's recheck all call settle(); it is idempotent,
 * so whoever comes second finds the order done.
 *
 *   1. ask Paystack: GET /transaction/verify/:reference (a webhook body is never
 *      trusted for anything but the reference)
 *   2. not success: nothing changes (only the 24 h rule in loop.ts abandons)
 *   3. success, under the order's row lock and the player's, in ONE transaction:
 *        another reference or other metadata    flagged details_mismatch
 *        a refund or dispute already noted      flagged refunded_or_disputed
 *        other amount or not NGN                flagged amount_mismatch
 *        a test payment on the live site        flagged test_payment
 *        the player is not active               flagged account_suspended
 *        paid after credit_until                flagged late_payment
 *      (an abandoned order paid inside its credit_until was paid on time: the
 *      24 h rule closed it without knowing, so it is credited on its own terms)
 *        otherwise                              paid: the purchases row, ONE
 *          ledger row (base + bonus, type purchase), the player's notice and the
 *          referrer's, all through recordPurchase (services/purchases.ts)
 *      A flag raises the admin alert payment_flagged in the same transaction.
 *
 * The Raffs are the order's (rate, price, base, bonus fixed at creation),
 * never the rate at the time of the payment. A unique violation on the
 * purchase reference means another caller won the race: 'already'.
 */
import { eq, sql } from 'drizzle-orm'
import { PAYMENT_FLAG_LABELS, type PaymentFlagReason } from '@raffwin/shared/topup'
import { appendAudit } from '../../admin/audit'
import type { AppContext } from '../../context'
import { uniqueViolation } from '../../db/client'
import { paymentOrders, users, type PaymentOrderRow } from '../../db/schema'
import { isProviderError, type ProviderError } from '../../lib/channels'
import { recordSecurityEvent } from '../../lib/security-events'
import type { VerifiedTransaction } from '../../providers/paystack'
import { raiseAdminAlert } from '../admin-alerts'
import { recordProviderOutcome } from '../integrations'
import { recordPurchase } from '../purchases'
import { paystackFor } from './terms'

/** Orders settle can still act on; every other status is final for it */
export const SETTLEABLE_STATUSES: readonly PaymentOrderRow['status'][] = ['pending', 'failed', 'abandoned']

export type SettleVia = 'webhook' | 'status' | 'reconcile' | 'admin'

/**
 * credited       Raffs were credited now
 * flagged        money arrived and was not credited; an admin decides
 * already        the order was settled before (or by a caller that won the race)
 * not_paid       Paystack does not report a success
 * unreachable    Paystack did not answer usefully; try again later
 * not_configured Paystack is not set up here
 * unmatched      a success under one of our references with no order (alert raised)
 */
export type SettleOutcome = 'credited' | 'flagged' | 'already' | 'not_paid' | 'unreachable' | 'not_configured' | 'unmatched'

export interface SettleOptions {
  /** An admin's recheck: an audit row in the same transaction when it changes the order */
  audit?: { adminId: string; ipHash: string | null }
}

const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`

/** A provider failure worth counting toward provider_failing: not "no such reference" */
export function countsAsProviderFailure(error: ProviderError): boolean {
  return error.kind !== 'rejected' || error.status === 401
}

/** The verify call itself, with what it said written on the order (loop columns only, never the status) */
export async function verifyOrder(ctx: AppContext, client: { verify(reference: string): Promise<VerifiedTransaction> }, reference: string, orderId: string | null, via: SettleVia): Promise<VerifiedTransaction | null> {
  let tx: VerifiedTransaction
  try {
    tx = await client.verify(reference)
  } catch (error) {
    if (!isProviderError(error)) throw error
    // The kind and message only: never the request, the URL or a header (8.1.16)
    ctx.log.warn({ provider: 'paystack', kind: error.kind, message: error.message, reference, via }, 'paystack verify failed; checked again later')
    if (countsAsProviderFailure(error)) await recordProviderOutcome(ctx, 'paystack', { ok: false, kind: error.kind, message: error.message })
    // The HTTP status too: a 401 (key rolled) is no answer about the payment, a 400 is (loop.ts)
    if (orderId) await noteCheck(ctx, orderId, verifyErrorStatus(error))
    return null
  }
  await recordProviderOutcome(ctx, 'paystack', { ok: true })
  if (orderId) await noteCheck(ctx, orderId, tx.status.slice(0, 40))
  return tx
}

/** What a failed verify writes in last_verify_status: 'error:<kind>' or 'error:<kind>:<http status>' */
export function verifyErrorStatus(error: ProviderError): string {
  return error.status ? `error:${error.kind}:${error.status}` : `error:${error.kind}`
}

async function noteCheck(ctx: AppContext, orderId: string, said: string): Promise<void> {
  await ctx.db
    .update(paymentOrders)
    .set({ lastCheckedAt: new Date(ctx.now()), checkCount: sql`${paymentOrders.checkCount} + 1`, lastVerifyStatus: said })
    .where(eq(paymentOrders.id, orderId))
}

interface FlagDecision {
  reason: PaymentFlagReason
  detail: string
}

/** Why a successful payment must not be credited by itself; null when it can be */
export function flagFor(ctx: AppContext, order: PaymentOrderRow, userStatus: string, tx: VerifiedTransaction, paidAt: Date): FlagDecision | null {
  const meta = tx.metadata
  const named: string[] = []
  if (tx.reference !== order.reference) named.push(`reference ${tx.reference.slice(0, 60)}`)
  if (meta.orderId !== order.id) named.push('another order in its metadata')
  if (meta.userId !== order.userId) named.push('another player in its metadata')
  if (named.length) return { reason: 'details_mismatch', detail: `Paystack's record names ${named.join(', ')}.` }

  // Read from the locked row: a refund or dispute webhook noted before the lock is always seen here
  if (order.refundedAt || order.disputedAt) {
    const what = [order.refundedAt ? 'a refund' : null, order.disputedAt ? 'a dispute (chargeback)' : null].filter(Boolean).join(' and ')
    return { reason: 'refunded_or_disputed', detail: `Paystack reported ${what} on this payment before it was credited.` }
  }

  if (tx.amountKobo !== order.nairaKobo || tx.currency !== 'NGN') {
    return { reason: 'amount_mismatch', detail: `Paid ${tx.currency} ${(tx.amountKobo / 100).toLocaleString('en-NG')}; the order asked for ${naira(order.nairaKobo)}.` }
  }
  if (ctx.config.NODE_ENV === 'production' && tx.domain !== 'live') {
    return { reason: 'test_payment', detail: `Paystack reports this payment on its ${tx.domain ?? 'unknown'} side, not live.` }
  }
  if (userStatus !== 'active') return { reason: 'account_suspended', detail: `The account was ${userStatus} when the payment arrived.` }
  // Paystack's paid_at decides, not our status: an order closed by the 24 h rule while
  // Paystack could not be asked may have been paid on time, and then its terms stand
  if (paidAt.getTime() > order.creditUntil.getTime()) {
    const minutes = Math.round((paidAt.getTime() - order.createdAt.getTime()) / 60_000)
    const closed = order.status === 'abandoned' ? ' The order had been closed after 24 hours without a payment when this payment arrived.' : ''
    return { reason: 'late_payment', detail: `Paid ${minutes} minutes after the order was made, after the time allowed for it.${closed}` }
  }
  return null
}

/** Paystack's figures, written on the order whatever happens to it */
function paystackColumns(tx: VerifiedTransaction, paidAt: Date) {
  return {
    paystackId: tx.id,
    paystackChannel: tx.channel?.slice(0, 40) ?? null,
    paystackDomain: tx.domain?.slice(0, 10) ?? null,
    paidKobo: tx.amountKobo,
    paidCurrency: tx.currency.slice(0, 10),
    feesKobo: tx.feesKobo,
    paidAt,
    lastVerifyStatus: tx.status.slice(0, 40),
  }
}

export async function settle(ctx: AppContext, reference: string, via: SettleVia, opts: SettleOptions = {}): Promise<SettleOutcome> {
  const [order] = await ctx.db.select().from(paymentOrders).where(eq(paymentOrders.reference, reference))
  if (order && !SETTLEABLE_STATUSES.includes(order.status)) return 'already'
  const paystack = await paystackFor(ctx)
  if (!paystack) return 'not_configured'

  const tx = await verifyOrder(ctx, paystack.client, reference, order?.id ?? null, via)
  if (!tx) return 'unreachable'
  if (tx.status !== 'success') return 'not_paid'
  if (!order) {
    await alertUnmatched(ctx, reference, tx)
    return 'unmatched'
  }

  // Paystack always dates a success; our clock only if it somehow did not
  const paidAt = tx.paidAt ?? new Date(ctx.now())
  let flagged: FlagDecision | null = null
  try {
    const done = await ctx.db.transaction(async (db) => {
      const [locked] = await db.select().from(paymentOrders).where(eq(paymentOrders.id, order.id)).for('update')
      if (!locked || !SETTLEABLE_STATUSES.includes(locked.status)) return false
      // The player's row is the lock for their balance: credits for one player queue here
      const [user] = await db.select().from(users).where(eq(users.id, locked.userId)).for('update')
      if (!user) throw new Error(`payment order ${locked.id} names no player`)
      const now = new Date(ctx.now())
      flagged = flagFor(ctx, locked, user.status, tx, paidAt)

      if (flagged) {
        await db
          .update(paymentOrders)
          .set({ ...paystackColumns(tx, paidAt), status: 'flagged', flagReason: flagged.reason, flagDetail: flagged.detail, flaggedAt: now, settledVia: via, updatedAt: now })
          .where(eq(paymentOrders.id, locked.id))
        await raiseAdminAlert(db, {
          kind: 'payment_flagged',
          severity: 'high',
          title: `A ${naira(tx.amountKobo)} payment was not credited`,
          body: `${PAYMENT_FLAG_LABELS[flagged.reason]}. ${flagged.detail} Reference ${locked.reference}. Open Payments to credit it or record that it was refunded.`,
          data: { orderId: locked.id, reference: locked.reference, userId: locked.userId, reason: flagged.reason, paidKobo: tx.amountKobo },
          dedupeKey: `payment_flagged:${locked.id}`,
        })
      } else {
        const purchase = await recordPurchase(ctx, db, user, {
          reference: locked.reference,
          origin: 'in_app',
          quoteId: locked.id,
          nairaKobo: locked.nairaKobo,
          rateId: locked.rateId,
          nairaPerRaffKobo: locked.nairaPerRaffKobo,
          baseRaffs: locked.baseRaffs,
          bonusRaffs: locked.bonusRaffs,
          paidAt,
        })
        await db
          .update(paymentOrders)
          .set({ ...paystackColumns(tx, paidAt), status: 'paid', purchaseId: purchase.id, creditedRaffs: purchase.raffs, creditedAt: now, settledVia: via, updatedAt: now })
          .where(eq(paymentOrders.id, locked.id))
      }
      if (opts.audit) {
        await appendAudit(db, {
          adminId: opts.audit.adminId,
          action: 'payments.recheck',
          targetType: 'payment_order',
          targetId: locked.id,
          before: { status: locked.status },
          after: { status: flagged ? 'flagged' : 'paid', flagReason: flagged?.reason ?? null },
          ipHash: opts.audit.ipHash,
        })
      }
      return true
    })
    if (!done) return 'already'
  } catch (error) {
    const index = uniqueViolation(error)
    if (index === 'purchases_reference_key' || index === 'payment_orders_purchase_key') return 'already'
    throw error
  }

  const decided = flagged as FlagDecision | null
  if (decided && (decided.reason === 'amount_mismatch' || decided.reason === 'details_mismatch' || decided.reason === 'test_payment')) {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'high',
      category: 'payment',
      kind: decided.reason === 'test_payment' ? 'payment_test_on_live' : 'payment_mismatch',
      ipHash: null,
      route: `topup settle (${via})`,
      userId: order.userId,
      details: { reference, orderId: order.id, reason: decided.reason },
      actionTaken: 'blocked',
    })
  }
  ctx.log.info({ reference, outcome: decided ? 'flagged' : 'credited', reason: decided?.reason, via }, 'top-up settled')
  return decided ? 'flagged' : 'credited'
}

/** A verified success under one of our references that no order holds: only an admin can tell what it was */
async function alertUnmatched(ctx: AppContext, reference: string, tx: VerifiedTransaction): Promise<void> {
  await raiseAdminAlert(ctx.db, {
    kind: 'unmatched_payment',
    severity: 'high',
    title: `A ${naira(tx.amountKobo)} payment matches no order`,
    body: `Paystack confirms a ${tx.currency} ${(tx.amountKobo / 100).toLocaleString('en-NG')} payment under reference ${reference}, but no top-up order has that reference. Nothing was credited. Find the player from Paystack's record before crediting anyone.`,
    data: { reference, paidKobo: tx.amountKobo, currency: tx.currency },
    dedupeKey: `unmatched_payment:${reference}`,
  })
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'payment',
    kind: 'payment_unmatched',
    ipHash: null,
    route: 'topup settle',
    details: { reference },
    actionTaken: 'none',
  })
}
