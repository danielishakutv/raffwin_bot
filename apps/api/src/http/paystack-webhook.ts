/**
 * POST /paystack/webhook (Apache serves it as /api/paystack/webhook): what
 * Paystack, through the payment forwarder, tells us about a charge (spec 2 and
 * 8.2.7). The decisions live in services/topup/webhook.ts; this file is the
 * HTTP side.
 *
 * app.ts calls mountPaystackWebhook BEFORE express.json(), because the
 * signature (x-paystack-signature, HMAC-SHA512) covers the raw bytes, and
 * hands it a limiter of its own (600 a minute per address) so a burst of
 * deliveries never eats into the players' /v1 budget.
 *
 * The answer goes out first and the work runs after it: Paystack retries a
 * slow answer, and a retry must never be what decides whether a payment
 * counts. Settling is idempotent, so a retry finds the order done. Should the
 * process stop between the answer and the work, the reconcile loop and the
 * player's status poll settle the order anyway.
 */
import express, { type Express, type RequestHandler } from 'express'
import type { AppContext } from '../context'
import { receiveWebhook } from '../services/topup/webhook'
import { requestMeta } from './middleware'

export const PAYSTACK_WEBHOOK_PATH = '/paystack/webhook'

/** Paystack events are small; anything larger is not one of theirs */
const WEBHOOK_BODY_LIMIT = '64kb'

export function mountPaystackWebhook(ctx: AppContext, app: Express, limiter: RequestHandler): void {
  app.post(PAYSTACK_WEBHOOK_PATH, limiter, express.raw({ type: () => true, limit: WEBHOOK_BODY_LIMIT }), handlePaystackWebhook(ctx))
}

/** Work started after the 200; tests wait for it with webhookWorkSettled() */
const inFlight = new Set<Promise<unknown>>()

export async function webhookWorkSettled(): Promise<void> {
  while (inFlight.size) await Promise.all([...inFlight])
}

function afterAnswer(ctx: AppContext, work: () => Promise<unknown>): void {
  const p: Promise<unknown> = work()
    .catch((error: unknown) => {
      // Logged, not lost: the reconcile loop verifies the order again within minutes
      ctx.log.error({ err: error }, 'paystack webhook work failed; the reconcile loop will settle it')
    })
    .finally(() => inFlight.delete(p))
  inFlight.add(p)
}

/** req.body is the raw Buffer (empty when no body was sent) */
function handlePaystackWebhook(ctx: AppContext): RequestHandler {
  return async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
    const verdict = await receiveWebhook(ctx, raw, req.get('x-paystack-signature'), requestMeta(ctx, req))
    res.status(verdict.status).end()
    if (verdict.status === 200 && verdict.work) afterAnswer(ctx, verdict.work)
  }
}
