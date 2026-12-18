/**
 * /v1/topup: buying Raffs inside the app with Paystack (spec 2 and 8.2).
 * Mounted by v1Routes at /v1/topup, under the 300 a minute /v1 limiter.
 * Every route here is authed. The webhook is not here: it needs the raw body,
 * see paystack-webhook.ts.
 *
 *   GET  /options      this hour's price, the packages, min and max, methods
 *   POST /             start a payment -> 201 { reference, authorizationUrl, ... }
 *   GET  /:reference   where one of the caller's own orders stands
 */
import { Router } from 'express'
import { topupReferenceParam } from '@raffwin/shared/topup'
import type { AppContext } from '../context'
import { HttpError } from '../lib/http-error'
import { createOrder, orderStatus } from '../services/topup/orders'
import { topupOptions } from '../services/topup/terms'
import { authOf, requestMeta, requireAuth } from './middleware'

export function topupRoutes(ctx: AppContext): Router {
  const router = Router()
  router.use(requireAuth(ctx))

  router.get('/options', async (req, res) => {
    res.json(await topupOptions(ctx, authOf(req).user))
  })

  router.post('/', async (req, res) => {
    res.status(201).json(await createOrder(ctx, authOf(req).user, req.body, requestMeta(ctx, req)))
  })

  router.get('/:reference', async (req, res) => {
    const reference = topupReferenceParam.safeParse(req.params.reference)
    // Not one of ours: answered exactly like someone else's order
    if (!reference.success) throw new HttpError('NOT_FOUND', 'No such payment.')
    res.json(await orderStatus(ctx, authOf(req).user, reference.data))
  })

  return router
}
