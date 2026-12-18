/**
 * Starting a top-up and following it (spec 2, 8.2.4 to 8.2.6, 8.2.9).
 *
 * createOrder (POST /v1/topup):
 *   1. the price on the player's screen must still be this hour's quote
 *      (rateId), or 409 RATE_EXPIRED and the client reloads the options;
 *   2. the amount goes through topupQuote, the same integer maths the screen
 *      runs (@raffwin/shared/topup): whole naira between min and max, base =
 *      floor(naira * 100 / price) >= 1, a bonus only for an amount equal to a
 *      package (the larger percent when two packages share an amount);
 *   3. at most 5 pending orders per player in an hour (failed ones do not
 *      count), under the player's row lock so two presses cannot both pass;
 *   4. the order is inserted and COMMITTED as pending, with everything it will
 *      be credited at, BEFORE Paystack is called: a crash after the call can
 *      never leave a payment with no order;
 *   5. Paystack initialize, exactly once per reference. A failure or timeout
 *      marks the order failed and answers 502 NOT_READY; the client makes a
 *      new idempotency key for the next press.
 * Paystack is given the player's own confirmed email (terms.ts paystackEmailFor).
 * With none, the answer is 409 EMAIL_REQUIRED before any order row or Paystack
 * call, checked again under the player's row lock of step 3.
 * A repeat of the same idempotency key returns the same order while it is
 * pending and has a payment page; with other values it is 400 INVALID_INPUT.
 *
 * orderStatus (GET /v1/topup/:reference): the player's own orders only. While
 * pending it asks Paystack again at most once every 5 s per order (claimed with
 * one conditional UPDATE, so two polls at the same instant make one call).
 */
import { randomBytes } from 'node:crypto'
import { and, count, eq, gte, isNull, lt, or } from 'drizzle-orm'
import { TOPUP_MESSAGES, paystackChannelsFor, topupBody, topupOutcome, topupQuote, type TopupStarted, type TopupStatus } from '@raffwin/shared/topup'
import type { AppContext, RequestMeta } from '../../context'
import { uniqueViolation } from '../../db/client'
import { ledger, paymentOrders, purchases, users, type PaymentOrderRow, type UserRow } from '../../db/schema'
import { isProviderError } from '../../lib/channels'
import { HttpError } from '../../lib/http-error'
import { recordProviderOutcome } from '../integrations'
import { currentQuote } from '../rates'
import { salesSettings } from '../settings'
import { countsAsProviderFailure, settle } from './settle'
import { emailRequired, paystackEmailFor, topupAvailability, topupCallbackUrl, type Paystack } from './terms'

/** Pending orders one player may start in an hour */
export const TOPUP_PENDING_PER_HOUR = 5
/** How long a payment is credited by itself after the order (8.2.4) */
export const TOPUP_CREDIT_WINDOW_MS = 2 * 3_600_000
/** The status poll asks Paystack at most this often per order */
export const TOPUP_RECHECK_MS = 5_000

/**
 * RAFF- and 32 upper-case hex (TOPUP_REFERENCE_RE): Raffle Win's payments
 * marked as ours on the Paystack account shared with another business.
 * Paystack takes letters, digits, '-', '.' and '='. Orders made before this
 * prefix carry rw_<32 lower-case hex> and are still recognised everywhere.
 */
export function newTopupReference(): string {
  return `RAFF-${randomBytes(16).toString('hex').toUpperCase()}`
}

function started(order: PaymentOrderRow): TopupStarted {
  return {
    reference: order.reference,
    authorizationUrl: order.authorizationUrl as string,
    naira: order.nairaKobo / 100,
    raffs: order.baseRaffs + order.bonusRaffs,
    bonusRaffs: order.bonusRaffs,
    payBy: order.creditUntil.toISOString(),
  }
}

/** The answer for a second press with the same idempotency key */
function repeatAnswer(order: PaymentOrderRow, body: { naira: number; method: string; rateId: string }): TopupStarted {
  if (order.nairaKobo !== body.naira * 100 || order.method !== body.method || order.rateId !== body.rateId) {
    throw new HttpError('INVALID_INPUT', 'This payment was already started with other details. Press Pay again.')
  }
  if (order.status === 'pending' && order.authorizationUrl) return started(order)
  if (order.status === 'failed') throw new HttpError('NOT_READY', TOPUP_MESSAGES.cannotStart, undefined, { status: 502 })
  if (order.status === 'pending') throw new HttpError('NOT_READY', 'This payment is still starting. Wait a moment, then press Pay again.')
  throw new HttpError('ALREADY_CLAIMED', 'This payment is already finished. Check your wallet, or start a new payment.')
}

async function byKey(ctx: AppContext, userId: string, key: string): Promise<PaymentOrderRow | undefined> {
  const [row] = await ctx.db
    .select()
    .from(paymentOrders)
    .where(and(eq(paymentOrders.userId, userId), eq(paymentOrders.idempotencyKey, key)))
  return row
}

export async function createOrder(ctx: AppContext, user: UserRow, raw: unknown, meta: RequestMeta): Promise<TopupStarted> {
  const body = topupBody.parse(raw)

  // A repeat press never starts a second payment, whatever else has changed since
  const earlier = await byKey(ctx, user.id, body.idempotencyKey)
  if (earlier) return repeatAnswer(earlier, body)

  const available = await topupAvailability(ctx, user.id)
  if (!available.enabled || !available.paystack) {
    throw new HttpError('NOT_READY', 'Buying Raffs in the app is not available right now. Try again later, or use a voucher code.')
  }
  const paystack = available.paystack
  // Never a made-up address: no confirmed email, no order (the screen asks for one first)
  if (paystackEmailFor(user) === null) throw emailRequired()

  const now = ctx.now()
  const quote = await currentQuote(ctx.db, now)
  if (body.rateId !== quote.id) throw new HttpError('RATE_EXPIRED', TOPUP_MESSAGES.rateExpired)
  const sales = await salesSettings(ctx.db)
  const q = topupQuote(body.naira, { nairaPerRaffKobo: quote.nairaPerRaffKobo, packages: sales.packages, minNaira: sales.minNaira, maxNaira: sales.maxNaira })
  if (!q.ok) throw new HttpError('INVALID_INPUT', `${q.message}.`, { naira: q.message })

  const reference = newTopupReference()
  let order: PaymentOrderRow
  try {
    order = await ctx.db.transaction(async (tx) => {
      // The player's row serialises their orders: the hourly count cannot be raced
      const [me] = await tx.select({ status: users.status, email: users.email, emailVerifiedAt: users.emailVerifiedAt }).from(users).where(eq(users.id, user.id)).for('update')
      if (!me || me.status !== 'active') throw new HttpError('ACCOUNT_SUSPENDED', 'This account cannot buy Raffs right now. Contact support.')
      // Again under the lock: an email removed since the request began cannot slip through
      const paystackEmail = paystackEmailFor(me)
      if (paystackEmail === null) throw emailRequired()
      const [pending] = await tx
        .select({ n: count() })
        .from(paymentOrders)
        .where(and(eq(paymentOrders.userId, user.id), eq(paymentOrders.status, 'pending'), gte(paymentOrders.createdAt, new Date(now - 3_600_000))))
      if ((pending?.n ?? 0) >= TOPUP_PENDING_PER_HOUR) {
        throw new HttpError('RATE_LIMITED', `You have started ${TOPUP_PENDING_PER_HOUR} payments in the last hour. Finish one, or try again in an hour.`)
      }
      const [row] = await tx
        .insert(paymentOrders)
        .values({
          userId: user.id,
          reference,
          idempotencyKey: body.idempotencyKey,
          method: body.method,
          nairaKobo: body.naira * 100,
          rateId: quote.id,
          nairaPerRaffKobo: quote.nairaPerRaffKobo,
          baseRaffs: q.baseRaffs,
          bonusRaffs: q.bonusRaffs,
          bonusPercent: q.bonusPercent,
          packageLabel: q.packageLabel,
          status: 'pending',
          paystackEmail,
          creditUntil: new Date(now + TOPUP_CREDIT_WINDOW_MS),
          ipHash: meta.ipHash,
          createdAt: new Date(now),
          updatedAt: new Date(now),
        })
        .returning()
      if (!row) throw new Error('payment order insert returned no row')
      return row
    })
  } catch (error) {
    // Two presses with one key at the same instant: the first one's order is the answer
    if (uniqueViolation(error) === 'payment_orders_idempotency_key') {
      const winner = await byKey(ctx, user.id, body.idempotencyKey)
      if (winner) return repeatAnswer(winner, body)
    }
    throw error
  }

  return initialize(ctx, paystack, order)
}

/** Paystack initialize for a committed pending order; called once per order, never again for its reference */
async function initialize(ctx: AppContext, paystack: Paystack, order: PaymentOrderRow): Promise<TopupStarted> {
  let failure: string
  try {
    const init = await paystack.client.initialize({
      email: order.paystackEmail,
      amountKobo: order.nairaKobo,
      reference: order.reference,
      callbackUrl: topupCallbackUrl(ctx),
      channels: paystackChannelsFor(order.method),
      metadata: { userId: order.userId, orderId: order.id },
    })
    await recordProviderOutcome(ctx, 'paystack', { ok: true })
    if (init.reference === order.reference) {
      const [row] = await ctx.db
        .update(paymentOrders)
        .set({ authorizationUrl: init.authorizationUrl, accessCode: init.accessCode, initializedAt: new Date(ctx.now()), updatedAt: new Date(ctx.now()) })
        .where(eq(paymentOrders.id, order.id))
        .returning()
      if (!row) throw new Error(`payment order ${order.id} vanished after initialize`)
      ctx.log.info({ reference: order.reference, nairaKobo: order.nairaKobo, raffs: order.baseRaffs + order.bonusRaffs }, 'top-up started')
      return started(row)
    }
    failure = 'rejected: Paystack answered with another reference'
  } catch (error) {
    if (!isProviderError(error)) throw error
    ctx.log.warn({ provider: 'paystack', kind: error.kind, message: error.message, reference: order.reference }, 'paystack initialize failed')
    if (countsAsProviderFailure(error)) await recordProviderOutcome(ctx, 'paystack', { ok: false, kind: error.kind, message: error.message })
    failure = `${error.kind}: ${error.message}`
  }
  // Only a still-pending order becomes failed; settle may act on it later if money arrives anyway
  await ctx.db
    .update(paymentOrders)
    .set({ status: 'failed', initError: failure.slice(0, 300), updatedAt: new Date(ctx.now()) })
    .where(and(eq(paymentOrders.id, order.id), eq(paymentOrders.status, 'pending')))
  throw new HttpError('NOT_READY', TOPUP_MESSAGES.cannotStart, undefined, { status: 502 })
}

const MESSAGES = {
  confirming: TOPUP_MESSAGES.confirming,
  credited: TOPUP_MESSAGES.credited,
  review: TOPUP_MESSAGES.review,
  not_received: TOPUP_MESSAGES.not_received,
  refunded: TOPUP_MESSAGES.refunded,
} as const

export async function orderStatus(ctx: AppContext, user: UserRow, reference: string): Promise<TopupStatus> {
  const mine = and(eq(paymentOrders.reference, reference), eq(paymentOrders.userId, user.id))
  let [order] = await ctx.db.select().from(paymentOrders).where(mine)
  if (!order) throw new HttpError('NOT_FOUND', 'No such payment.')

  if (order.status === 'pending') {
    const now = ctx.now()
    const claimed = await ctx.db
      .update(paymentOrders)
      .set({ lastCheckedAt: new Date(now) })
      .where(
        and(
          eq(paymentOrders.id, order.id),
          eq(paymentOrders.status, 'pending'),
          or(isNull(paymentOrders.lastCheckedAt), lt(paymentOrders.lastCheckedAt, new Date(now - TOPUP_RECHECK_MS))),
        ),
      )
      .returning({ id: paymentOrders.id })
    if (claimed.length) {
      const outcome = await settle(ctx, reference, 'status')
      // Nothing was asked: the claim's time must not pass for a check, or the 24 h rule (loop.ts)
      // could close the order on an answer Paystack gave before its 24th hour
      if (outcome === 'not_configured') {
        await ctx.db
          .update(paymentOrders)
          .set({ lastCheckedAt: order.lastCheckedAt })
          .where(and(eq(paymentOrders.id, order.id), eq(paymentOrders.lastCheckedAt, new Date(now))))
      }
      ;[order] = await ctx.db.select().from(paymentOrders).where(mine)
      if (!order) throw new Error(`payment order ${reference} vanished during a status check`)
    }
  }

  let balance: number | null = null
  if (order.purchaseId) {
    const [row] = await ctx.db
      .select({ balance: ledger.balanceAfter })
      .from(purchases)
      .innerJoin(ledger, eq(ledger.id, purchases.ledgerId))
      .where(eq(purchases.id, order.purchaseId))
    balance = row?.balance ?? null
  }
  return {
    status: order.status,
    naira: order.nairaKobo / 100,
    raffs: order.creditedRaffs ?? order.baseRaffs + order.bonusRaffs,
    bonusRaffs: order.status === 'resolved_credited' ? 0 : order.bonusRaffs,
    creditedAt: order.creditedAt?.toISOString() ?? null,
    message: MESSAGES[topupOutcome(order.status)],
    balance,
  }
}
