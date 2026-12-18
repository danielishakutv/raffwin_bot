/**
 * Provider keys and settings for Paystack, Termii and ZeptoMail (spec 3.2,
 * 8.2.3, 8.3.4, 8.3.5), all with perm('integrations.manage') (super admin
 * only by default):
 *   GET  /integrations              every provider: settings, which secrets are set
 *                                   (with their last 4 characters), last test; never a secret
 *   PUT  /integrations/:key         { config?, secrets?, enabled? }: '' keeps a secret,
 *                                   null clears it; audited by field name, high security event
 *   POST /integrations/:key/test    { to? } -> { ok, message }
 * Mounted by adminRoutes on /admin/v1 (no path of its own), after
 * auditEveryRequest. No r.use(): it would run for every admin request.
 */
import { Router } from 'express'
import { integrationKeyParam, integrationPutBody, integrationTestBody } from '@raffwin/shared/messaging'
import type { AppContext } from '../context'
import { requestMeta } from '../http/middleware'
import { HttpError } from '../lib/http-error'
import { listIntegrations, saveIntegration } from '../services/integrations'
import { testIntegration } from './integrations'
import { adminRouteKit } from './route-helpers'

export function integrationsRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, perm, adminId } = adminRouteKit(ctx)
  const keyOf = (raw: unknown) => {
    const key = integrationKeyParam.safeParse(raw)
    if (!key.success) throw new HttpError('NOT_FOUND', 'No such integration.')
    return key.data
  }

  r.get('/integrations', authed, perm('integrations.manage'), async (_req, res) => {
    res.set('cache-control', 'no-store')
    res.json(await listIntegrations(ctx))
  })

  r.put('/integrations/:key', authed, perm('integrations.manage'), async (req, res) => {
    const key = keyOf(req.params.key)
    res.json(await saveIntegration(ctx, adminId(req), key, integrationPutBody.parse(req.body), requestMeta(ctx, req)))
  })

  r.post('/integrations/:key/test', authed, perm('integrations.manage'), async (req, res) => {
    const key = keyOf(req.params.key)
    res.json(await testIntegration(ctx, adminId(req), key, integrationTestBody.parse(req.body ?? {})))
  })

  return r
}
