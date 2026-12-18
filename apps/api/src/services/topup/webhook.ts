/**
 * What a Paystack webhook delivery does (spec 2 and 8.2.7), in this order:
 *
 *   1. the signature (HMAC-SHA512 of the raw body with the secret key,
 *      timing-safe); bad: 401 and a security event
 *   2. parse; read the reference from data.reference, data.transaction_reference
 *      or data.transaction.reference
 *   3. not ours: 200 and NOTHING stored. Ours is exactly ^RAFF-[0-9A-F]{32}$
 *      (every new order) or ^rw_[0-9a-f]{32}$ (orders made before the RAFF-
 *      prefix; never made again), as isTopupReference in @raffwin/shared
 *      says. The Paystack account is shared with another business, and a
 *      forwarder sends us every event on it: any other reference, in any
 *      other case or length, is theirs.
 *   4. ours: the event is stored once (payment_events.payload_hash; a
 *      redelivery is not an error and does not skip the work), 200
 *   5. after the answer: charge.success -> settle; refund.processed,
 *      refund.pending -> refunded_at; charge.dispute.* -> disputed_at, each with
 *      a high alert once per order and kind. No Raffs are taken back by
 *      themselves: an admin decides.
 *
 * The webhook is a shortcut, never a requirement: the status poll and the
 * reconcile loop settle every order without it.
 */
import { createHash } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { isTopupReference } from '@raffwin/shared/topup'
import type { AppContext, RequestMeta } from '../../context'
import { paymentEvents, paymentOrders, type PaymentOrderRow } from '../../db/schema'
import { recordSecurityEvent } from '../../lib/security-events'
import { verifyPaystackSignature } from '../../providers/paystack'
import { raiseAdminAlert } from '../admin-alerts'
import { settle } from './settle'
import { getPaystack } from '../integrations'

interface WebhookBody {
  event?: unknown
  data?: {
    reference?: unknown
    transaction_reference?: unknown
    transaction?: { reference?: unknown }
  }
}

export type WebhookVerdict =
  /** No Paystack key here: nothing can be checked */
  | { status: 503 }
  | { status: 401 }
  /** Answered 200; `work` runs after the answer (null: nothing to do) */
  | { status: 200; work: (() => Promise<unknown>) | null }

/** The reference in the places Paystack puts it, whatever the event */
export function referenceOf(body: WebhookBody): unknown {
  return body.data?.reference ?? body.data?.transaction_reference ?? body.data?.transaction?.reference ?? null
}

export async function receiveWebhook(ctx: AppContext, raw: Buffer, signature: string | undefined, meta: RequestMeta): Promise<WebhookVerdict> {
  const paystack = await getPaystack(ctx)
  if (!paystack) {
    // Without the key no event can be trusted; the forwarder retries, and the loop settles our orders once a key is back
    ctx.log.warn({ route: meta.route }, 'paystack webhook received while Paystack is not set up; answered 503')
    return { status: 503 }
  }
  if (!verifyPaystackSignature(raw, signature, paystack.secretKey)) {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'high',
      category: 'webhook',
      kind: 'paystack_bad_signature',
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { bytes: raw.length, signed: Boolean(signature) },
      actionTaken: 'blocked',
    })
    return { status: 401 }
  }

  let body: WebhookBody
  try {
    body = JSON.parse(raw.toString('utf8')) as WebhookBody
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    // Signed by Paystack yet not JSON: nothing to act on, and a retry would not change it
    ctx.log.warn({ bytes: raw.length }, 'signed paystack webhook body is not JSON; ignored')
    return { status: 200, work: null }
  }
  if (!body || typeof body !== 'object') return { status: 200, work: null }
  const reference = referenceOf(body)
  // Another business's payment on the shared account: acknowledged, never kept
  if (!isTopupReference(reference)) return { status: 200, work: null }

  const event = typeof body.event === 'string' && body.event ? body.event.slice(0, 64) : 'unknown'
  const [order] = await ctx.db.select().from(paymentOrders).where(eq(paymentOrders.reference, reference))
  await ctx.db
    .insert(paymentEvents)
    .values({
      event,
      reference,
      orderId: order?.id ?? null,
      payloadHash: createHash('sha256').update(raw).digest('hex'),
      payload: body as Record<string, unknown>,
      ipHash: meta.ipHash,
      receivedAt: new Date(ctx.now()),
    })
    // The same delivery again is stored once and still handled
    .onConflictDoNothing({ target: paymentEvents.payloadHash })

  if (event === 'charge.success') return { status: 200, work: () => settle(ctx, reference, 'webhook') }
  if (event === 'refund.processed' || event === 'refund.pending') {
    return { status: 200, work: order ? () => markAfterPayment(ctx, order, 'refund', event) : null }
  }
  if (event.startsWith('charge.dispute.')) {
    return { status: 200, work: order ? () => markAfterPayment(ctx, order, 'dispute', event) : null }
  }
  return { status: 200, work: null }
}

/** A refund or a dispute on one of our orders: noted on the order, one high alert per order and kind */
async function markAfterPayment(ctx: AppContext, order: PaymentOrderRow, kind: 'refund' | 'dispute', event: string): Promise<void> {
  const now = new Date(ctx.now())
  const naira = `₦${(order.nairaKobo / 100).toLocaleString('en-NG')}`
  await ctx.db.transaction(async (tx) => {
    if (kind === 'refund') {
      await tx.update(paymentOrders).set({ refundedAt: now, updatedAt: now }).where(and(eq(paymentOrders.id, order.id), isNull(paymentOrders.refundedAt)))
    } else {
      await tx.update(paymentOrders).set({ disputedAt: now, updatedAt: now }).where(and(eq(paymentOrders.id, order.id), isNull(paymentOrders.disputedAt)))
    }
    await raiseAdminAlert(tx, {
      kind: kind === 'refund' ? 'payment_refunded' : 'payment_disputed',
      severity: 'high',
      title: kind === 'refund' ? `A ${naira} top-up was refunded in Paystack` : `A ${naira} top-up is disputed (chargeback)`,
      body: `Paystack sent ${event} for reference ${order.reference}. Raffs already credited are not taken back by themselves: look at the player's balance and decide whether to correct it.`,
      data: { orderId: order.id, reference: order.reference, userId: order.userId, event, orderStatus: order.status },
      dedupeKey: `${kind === 'refund' ? 'payment_refunded' : 'payment_disputed'}:${order.id}`,
    })
  })
}
