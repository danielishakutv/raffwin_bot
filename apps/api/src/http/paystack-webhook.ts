/**
 * POST /paystack/webhook (Apache serves it as /api/paystack/webhook): what
 * Paystack, through the payment forwarder, tells us about a charge (owner:
 * payments package, spec 2 and 8.2.7).
 *
 * app.ts calls mountPaystackWebhook BEFORE express.json(), because the
 * signature (x-paystack-signature, HMAC-SHA512) covers the raw bytes, and
 * hands it a limiter of its own (600 a minute per address) so a burst of
 * deliveries never eats into the players' /v1 budget.
 *
 * Until the payments package fills in handlePaystackWebhook the route answers
 * exactly like a path that does not exist (404 NOT_FOUND), so mounting it
 * changes nothing a caller can see. The raw parser is already in place:
 * req.body is a Buffer (empty when no body was sent).
 */
import express, { type Express, type RequestHandler } from 'express'
import type { AppContext } from '../context'
import { HttpError } from '../lib/http-error'

export const PAYSTACK_WEBHOOK_PATH = '/paystack/webhook'

/** Paystack events are small; anything larger is not one of theirs */
const WEBHOOK_BODY_LIMIT = '64kb'

export function mountPaystackWebhook(ctx: AppContext, app: Express, limiter: RequestHandler): void {
  app.post(PAYSTACK_WEBHOOK_PATH, limiter, express.raw({ type: () => true, limit: WEBHOOK_BODY_LIMIT }), handlePaystackWebhook(ctx))
}

/** The handler itself: req.body is the raw Buffer. Replaced by the payments package. */
function handlePaystackWebhook(_ctx: AppContext): RequestHandler {
  return () => {
    throw new HttpError('NOT_FOUND', 'No such endpoint.')
  }
}
