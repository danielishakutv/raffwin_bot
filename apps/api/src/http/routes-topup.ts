/**
 * /v1/topup: buying Raffs inside the app with Paystack (owner: payments
 * package, spec 2 and 8.2): GET /options, POST / and GET /:reference.
 * Mounted by v1Routes at /v1/topup, under the 300 a minute /v1 limiter.
 * Every route here is authed (requireAuth from ./middleware). The webhook is
 * not here: it needs the raw body, see paystack-webhook.ts.
 */
import { Router } from 'express'
import type { AppContext } from '../context'

export function topupRoutes(_ctx: AppContext): Router {
  const router = Router()
  return router
}
