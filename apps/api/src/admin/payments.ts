/**
 * In-app payment orders for the admin (spec 2, 8.2.8, 8.2.11): the list, one
 * order with its webhook events, a recheck with Paystack, resolving a flagged
 * order, and the Paystack fees for Finance.
 *
 * Resolve works only on a flagged order, under its row lock, in one
 * transaction with an audit row and a reason of at least 10 characters:
 *   credit     refused when a refund or dispute was noted on the order (before
 *              Paystack is asked and again under the lock); Paystack is asked
 *              again and must still say success (so not reversed), NGN, and
 *              (production) live. The Raffs are
 *              what the money PAID buys at THIS hour's price, no bonus
 *              (base = floor(verified kobo / price)), written through the same
 *              insert as settle (recordPurchase). Above sales.max_naira only a
 *              super admin may credit.
 *   refunded   the money went back outside Raffle Win: the reason is recorded,
 *              nothing is credited.
 * A second resolve answers ALREADY_CLAIMED.
 *
 * admin/finance.ts is not changed (8.2.11): in-app sales are purchases rows,
 * so Finance "cash" counts them already; the fees are reported here.
 */
import { and, desc, eq, gte, inArray, lt, lte, or, sql, type SQL } from 'drizzle-orm'
import type { Page } from '@raffwin/shared'
import type { AdminPayment, AdminPaymentDetail, PaymentResolveBody, PaymentsSummary } from '@raffwin/shared/admin-web'
import { topupReferenceFrom, type TopupOrderStatus } from '@raffwin/shared/topup'
import { normalizeNigerianPhone } from '@raffwin/shared'
import type { AppContext } from '../context'
import { uniqueViolation } from '../db/client'
import { adminUsers, paymentEvents, paymentOrders, users, type PaymentOrderRow } from '../db/schema'
import { isProviderError } from '../lib/channels'
import { HttpError } from '../lib/http-error'
import type { VerifiedTransaction } from '../providers/paystack'
import { recordPurchase } from '../services/purchases'
import { currentQuote } from '../services/rates'
import { getSetting } from '../services/settings'
import { settle, verifyOrder, type SettleOutcome } from '../services/topup/settle'
import { paystackFor } from '../services/topup/terms'
import { appendAudit } from './audit'

const naira = (kobo: number) => kobo / 100
const iso = (d: Date | null) => d?.toISOString() ?? null

function toPayment(o: PaymentOrderRow, username: string | null): AdminPayment {
  return {
    id: o.id,
    reference: o.reference,
    status: o.status as TopupOrderStatus,
    method: o.method,
    userId: o.userId,
    username,
    naira: naira(o.nairaKobo),
    nairaPerRaffKobo: o.nairaPerRaffKobo,
    baseRaffs: o.baseRaffs,
    bonusRaffs: o.bonusRaffs,
    creditedRaffs: o.creditedRaffs,
    createdAt: o.createdAt.toISOString(),
    payBy: o.creditUntil.toISOString(),
    paidAt: iso(o.paidAt),
    creditedAt: iso(o.creditedAt),
    flagReason: o.flagReason,
    flagDetail: o.flagDetail,
    flaggedAt: iso(o.flaggedAt),
    refundedAt: iso(o.refundedAt),
    disputedAt: iso(o.disputedAt),
  }
}

/* List ---------------------------------------------------------------------------------- */

export interface PaymentsFilter {
  status?: TopupOrderStatus
  q?: string
  cursor?: string
  limit: number
}

/** A search box entry: a reference, an order or player id, a phone, an email or a username */
function searchCondition(q: string): SQL {
  const term = q.trim()
  // A reference pasted in any case, matched exactly in the form it is stored in
  const reference = topupReferenceFrom(term)
  if (reference) return eq(paymentOrders.reference, reference)
  if (/^[0-9a-f-]{36}$/i.test(term)) return or(eq(paymentOrders.id, term.toLowerCase()), eq(paymentOrders.userId, term.toLowerCase())) as SQL
  const phone = normalizeNigerianPhone(term)
  if (phone) return eq(users.phone, phone)
  if (term.includes('@') && !term.startsWith('@')) return sql`lower(${users.email}) = ${term.toLowerCase()}`
  return sql`lower(${users.username}) = ${term.replace(/^@/, '').toLowerCase()}`
}

function parseCursor(cursor: string | undefined): { at: Date; id: string } | null {
  if (!cursor) return null
  const [at, id] = cursor.split('|')
  const t = Date.parse(at ?? '')
  if (!Number.isFinite(t) || !id || !/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError('INVALID_INPUT', 'That page link is not valid. Reload the list.')
  return { at: new Date(t), id }
}

export async function listPayments(ctx: AppContext, f: PaymentsFilter): Promise<Page<AdminPayment>> {
  const after = parseCursor(f.cursor)
  const where = and(
    f.status ? eq(paymentOrders.status, f.status) : undefined,
    f.q ? searchCondition(f.q) : undefined,
    after
      ? or(lt(paymentOrders.createdAt, after.at), and(eq(paymentOrders.createdAt, after.at), lt(paymentOrders.id, after.id)))
      : undefined,
  )
  const rows = await ctx.db
    .select({ order: paymentOrders, username: users.username })
    .from(paymentOrders)
    .innerJoin(users, eq(users.id, paymentOrders.userId))
    .where(where)
    .orderBy(desc(paymentOrders.createdAt), desc(paymentOrders.id))
    .limit(f.limit + 1)
  const page = rows.slice(0, f.limit)
  const last = page[page.length - 1]
  return {
    items: page.map((r) => toPayment(r.order, r.username)),
    nextCursor: rows.length > f.limit && last ? `${last.order.createdAt.toISOString()}|${last.order.id}` : null,
  }
}

/* Detail -------------------------------------------------------------------------------- */

export async function paymentDetail(ctx: AppContext, id: string): Promise<AdminPaymentDetail> {
  const [row] = await ctx.db
    .select({ order: paymentOrders, username: users.username, resolvedBy: adminUsers.name })
    .from(paymentOrders)
    .innerJoin(users, eq(users.id, paymentOrders.userId))
    .leftJoin(adminUsers, eq(adminUsers.id, paymentOrders.resolvedByAdminId))
    .where(eq(paymentOrders.id, id))
  if (!row) throw new HttpError('NOT_FOUND', 'No such payment.')
  const o = row.order
  const events = await ctx.db
    .select({ event: paymentEvents.event, receivedAt: paymentEvents.receivedAt })
    .from(paymentEvents)
    .where(eq(paymentEvents.reference, o.reference))
    .orderBy(desc(paymentEvents.receivedAt))
    .limit(50)
  return {
    ...toPayment(o, row.username),
    paystackChannel: o.paystackChannel,
    paystackDomain: o.paystackDomain,
    paidNaira: o.paidKobo === null ? null : naira(o.paidKobo),
    paidCurrency: o.paidCurrency,
    feesNaira: o.feesKobo === null ? null : naira(o.feesKobo),
    lastCheckedAt: iso(o.lastCheckedAt),
    lastVerifyStatus: o.lastVerifyStatus,
    settledVia: o.settledVia,
    initError: o.initError,
    resolution: o.resolution,
    resolveReason: o.resolveReason,
    resolvedBy: row.resolvedBy ?? null,
    resolvedAt: iso(o.resolvedAt),
    events: events.map((e) => ({ event: e.event, receivedAt: e.receivedAt.toISOString() })),
  }
}

async function orderById(ctx: AppContext, id: string): Promise<PaymentOrderRow> {
  const [o] = await ctx.db.select().from(paymentOrders).where(eq(paymentOrders.id, id))
  if (!o) throw new HttpError('NOT_FOUND', 'No such payment.')
  return o
}

/* Recheck ------------------------------------------------------------------------------- */

const RECHECK_SAYS: Record<SettleOutcome, string> = {
  credited: 'Paystack confirmed the payment and the Raffs were credited.',
  flagged: 'Paystack confirmed a payment that cannot be credited by itself. It is now flagged for a decision.',
  already: 'This order was already settled. Nothing changed.',
  not_paid: 'Paystack does not report a successful payment for this order yet.',
  unreachable: 'Paystack did not answer. Try again in a minute.',
  not_configured: 'Paystack is not set up in Settings > Integrations, so nothing can be checked.',
  unmatched: 'Paystack confirms a payment with no order here.',
}

/** POST /payments/:id/recheck: settle once more, now; an audit row when it changes the order */
export async function recheckPayment(ctx: AppContext, adminId: string, id: string, ipHash: string | null): Promise<{ outcome: SettleOutcome; message: string; payment: AdminPaymentDetail }> {
  const order = await orderById(ctx, id)
  const outcome = await settle(ctx, order.reference, 'admin', { audit: { adminId, ipHash } })
  return { outcome, message: RECHECK_SAYS[outcome], payment: await paymentDetail(ctx, id) }
}

/* Resolve ------------------------------------------------------------------------------- */

function refuseUnlessFlagged(o: Pick<PaymentOrderRow, 'status'>): void {
  if (o.status === 'resolved_credited' || o.status === 'resolved_refunded') {
    throw new HttpError('ALREADY_CLAIMED', 'This payment was already resolved. Nothing changed.')
  }
  if (o.status !== 'flagged') throw new HttpError('NOT_READY', 'Only a flagged payment can be resolved. Use Recheck for the others.')
}

/**
 * A refund or a chargeback noted by the webhook: the money went back, or may.
 * Checked before Paystack is asked and again on the locked row, so a refund
 * noted while the admin's verify was in flight is still seen.
 */
function refuseRefundedOrDisputed(o: Pick<PaymentOrderRow, 'refundedAt' | 'disputedAt'>): void {
  if (o.refundedAt) throw new HttpError('NOT_READY', 'Paystack reported a refund for this payment, so it cannot be credited. Mark it refunded instead.')
  if (o.disputedAt) {
    throw new HttpError(
      'NOT_READY',
      'Paystack reported a dispute (chargeback) on this payment, so it cannot be credited here. If the dispute is settled in your favour, correct the balance with an adjustment.',
    )
  }
}

/** Paystack again, before an admin credits: still success, NGN, live in production (refunds and disputes: refuseRefundedOrDisputed) */
async function verifiedForCredit(ctx: AppContext, order: PaymentOrderRow): Promise<VerifiedTransaction> {
  const paystack = await paystackFor(ctx)
  if (!paystack) throw new HttpError('NOT_READY', 'Paystack is not set up in Settings > Integrations, so the payment cannot be checked before crediting.')
  let tx: VerifiedTransaction | null
  try {
    tx = await verifyOrder(ctx, paystack.client, order.reference, order.id, 'admin')
  } catch (error) {
    if (isProviderError(error)) throw new HttpError('NOT_READY', 'Paystack did not answer. Try again in a minute.')
    throw error
  }
  if (!tx) throw new HttpError('NOT_READY', 'Paystack did not answer. Try again in a minute.')
  if (tx.reference !== order.reference) throw new HttpError('NOT_READY', 'Paystack answered for another reference, so this cannot be credited. Check the payment in Paystack.')
  if (tx.status !== 'success') throw new HttpError('NOT_READY', `Paystack now says this payment is "${tx.status.slice(0, 30)}", so it cannot be credited.`)
  if (tx.currency !== 'NGN') throw new HttpError('NOT_READY', `The payment was made in ${tx.currency.slice(0, 10)}, not naira, so it cannot be credited here.`)
  if (ctx.config.NODE_ENV === 'production' && tx.domain !== 'live') {
    throw new HttpError('NOT_READY', 'Paystack reports a test payment, which is never credited on the live site.')
  }
  return tx
}

export async function resolvePayment(
  ctx: AppContext,
  admin: { id: string; isSuper: boolean },
  id: string,
  body: PaymentResolveBody,
  ipHash: string | null,
): Promise<AdminPaymentDetail> {
  const order = await orderById(ctx, id)
  refuseUnlessFlagged(order)

  let credit: { tx: VerifiedTransaction; rateId: string; nairaPerRaffKobo: number; baseRaffs: number } | null = null
  if (body.action === 'credit') {
    refuseRefundedOrDisputed(order)
    const tx = await verifiedForCredit(ctx, order)
    const quote = await currentQuote(ctx.db, ctx.now())
    const baseRaffs = Math.floor(tx.amountKobo / quote.nairaPerRaffKobo)
    if (baseRaffs < 1) throw new HttpError('NOT_READY', 'The amount paid buys less than one Raff at this hour\'s price, so there is nothing to credit. Mark it refunded instead.')
    const maxNaira = await getSetting(ctx.db, 'sales.max_naira')
    if (tx.amountKobo > maxNaira * 100 && !admin.isSuper) {
      throw new HttpError('FORBIDDEN', `Only a super admin can credit a payment above ₦${maxNaira.toLocaleString('en-NG')}.`)
    }
    credit = { tx, rateId: quote.id, nairaPerRaffKobo: quote.nairaPerRaffKobo, baseRaffs }
  }

  try {
    await ctx.db.transaction(async (db) => {
      const [locked] = await db.select().from(paymentOrders).where(eq(paymentOrders.id, id)).for('update')
      if (!locked) throw new HttpError('NOT_FOUND', 'No such payment.')
      refuseUnlessFlagged(locked)
      const now = new Date(ctx.now())
      const decided = { resolution: body.action, resolveReason: body.reason, resolvedByAdminId: admin.id, resolvedAt: now, updatedAt: now }

      if (credit) {
        refuseRefundedOrDisputed(locked)
        const [user] = await db.select().from(users).where(eq(users.id, locked.userId)).for('update')
        if (!user) throw new Error(`payment order ${locked.id} names no player`)
        const { tx } = credit
        const paidAt = tx.paidAt ?? locked.paidAt ?? now
        const purchase = await recordPurchase(ctx, db, user, {
          reference: locked.reference,
          origin: 'in_app',
          quoteId: locked.id,
          nairaKobo: tx.amountKobo,
          rateId: credit.rateId,
          nairaPerRaffKobo: credit.nairaPerRaffKobo,
          baseRaffs: credit.baseRaffs,
          bonusRaffs: 0,
          paidAt,
        })
        await db
          .update(paymentOrders)
          .set({
            ...decided,
            status: 'resolved_credited',
            purchaseId: purchase.id,
            creditedRaffs: purchase.raffs,
            creditedAt: now,
            settledVia: 'admin',
            paidKobo: tx.amountKobo,
            paidCurrency: tx.currency.slice(0, 10),
            paidAt,
            feesKobo: tx.feesKobo ?? locked.feesKobo,
            paystackDomain: tx.domain?.slice(0, 10) ?? locked.paystackDomain,
          })
          .where(eq(paymentOrders.id, locked.id))
        await appendAudit(db, {
          adminId: admin.id,
          action: 'payments.resolve',
          targetType: 'payment_order',
          targetId: locked.id,
          before: { status: locked.status, flagReason: locked.flagReason },
          after: { status: 'resolved_credited', raffs: purchase.raffs, paidKobo: tx.amountKobo, nairaPerRaffKobo: credit.nairaPerRaffKobo, reason: body.reason },
          ipHash,
        })
      } else {
        await db.update(paymentOrders).set({ ...decided, status: 'resolved_refunded' }).where(eq(paymentOrders.id, locked.id))
        await appendAudit(db, {
          adminId: admin.id,
          action: 'payments.resolve',
          targetType: 'payment_order',
          targetId: locked.id,
          before: { status: locked.status, flagReason: locked.flagReason },
          after: { status: 'resolved_refunded', reason: body.reason },
          ipHash,
        })
      }
    })
  } catch (error) {
    // The reference was credited by a racing resolve: the order is resolved already
    if (uniqueViolation(error) === 'purchases_reference_key') throw new HttpError('ALREADY_CLAIMED', 'This payment was already resolved. Nothing changed.')
    throw error
  }
  return paymentDetail(ctx, id)
}

/* Summary ------------------------------------------------------------------------------- */

export interface Period {
  from: Date | null
  to: Date | null
}

function within(column: typeof paymentOrders.creditedAt | typeof paymentOrders.flaggedAt, p: Period): SQL | undefined {
  return and(p.from ? gte(column, p.from) : undefined, p.to ? lte(column, p.to) : undefined)
}

/** GET /payments/summary: fees and flagged money for Finance; never subtracted from profit there */
export async function paymentsSummary(ctx: AppContext, p: Period): Promise<PaymentsSummary> {
  const [paid] = await ctx.db
    .select({
      count: sql<string>`count(*)`,
      paidKobo: sql<string>`coalesce(sum(coalesce(${paymentOrders.paidKobo}, ${paymentOrders.nairaKobo})), 0)`,
      feesKobo: sql<string>`coalesce(sum(${paymentOrders.feesKobo}), 0)`,
      feesKnown: sql<string>`count(${paymentOrders.feesKobo})`,
    })
    .from(paymentOrders)
    .where(and(inArray(paymentOrders.status, ['paid', 'resolved_credited']), within(paymentOrders.creditedAt, p)))
  const [flagged] = await ctx.db
    .select({ kobo: sql<string>`coalesce(sum(coalesce(${paymentOrders.paidKobo}, ${paymentOrders.nairaKobo})), 0)` })
    .from(paymentOrders)
    .where(and(eq(paymentOrders.status, 'flagged'), within(paymentOrders.flaggedAt, p)))
  return {
    paystackFeesNaira: Number(paid?.feesKobo ?? 0) / 100,
    feesKnownFor: Number(paid?.feesKnown ?? 0),
    flaggedNaira: Number(flagged?.kobo ?? 0) / 100,
    paidCount: Number(paid?.count ?? 0),
    paidNaira: Number(paid?.paidKobo ?? 0) / 100,
  }
}
