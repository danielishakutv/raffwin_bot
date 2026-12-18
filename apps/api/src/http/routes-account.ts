/**
 * /v1/account: a signed-in player's own sign-in details (owner: player auth
 * package, spec 1.4 and 8.1.9 to 8.1.11): add or change a phone or email,
 * change or first set the password, list and end sessions.
 * Mounted by v1Routes at /v1/account, under the 300 a minute /v1 limiter.
 * Every route here is authed: requireAuth runs for the whole router, which
 * only affects this router because it is mounted on its own path.
 */
import { Router } from 'express'
import { z } from 'zod'
import { contactStartBody, contactVerifyBody, passwordChangeBody, passwordFirstBody } from '@raffwin/shared/web-auth'
import type { AppContext } from '../context'
import { HttpError } from '../lib/http-error'
import { changePassword, contactStart, contactVerify } from '../services/web-auth/account-settings'
import { passwordFirst } from '../services/web-auth/claim'
import { afterResponse } from '../services/web-auth/delivery'
import { listSessions, revokeSession } from '../services/web-auth/sessions'
import { authOf, requestMeta, requireAuth } from './middleware'
import { sendChallenge, sendSessionOrChallenge } from './routes-auth'

const sessionId = z.string().uuid()

export function accountRoutes(ctx: AppContext): Router {
  const router = Router()
  router.use(requireAuth(ctx))

  router.post('/contact/start', async (req, res) => {
    const body = contactStartBody.parse(req.body)
    sendChallenge(ctx, res, await contactStart(ctx, authOf(req).user, body, requestMeta(ctx, req)), 'contact code')
  })

  router.post('/contact/verify', async (req, res) => {
    const saved = await contactVerify(ctx, authOf(req).user, contactVerifyBody.parse(req.body), requestMeta(ctx, req))
    res.json(saved.profile)
    if (saved.notifyOld) afterResponse(ctx, 'old contact notice', saved.notifyOld)
  })

  router.post('/password', async (req, res) => {
    const { user, sessionId: current } = authOf(req)
    await changePassword(ctx, user, current, passwordChangeBody.parse(req.body), requestMeta(ctx, req))
    res.status(204).end()
  })

  router.post('/password/first', async (req, res) => {
    const outcome = await passwordFirst(ctx, authOf(req).user, passwordFirstBody.parse(req.body), requestMeta(ctx, req))
    sendSessionOrChallenge(ctx, res, outcome, 'first password contact code')
  })

  router.get('/sessions', async (req, res) => {
    const { user, sessionId: current } = authOf(req)
    res.json(await listSessions(ctx, user, current))
  })

  router.post('/sessions/:id/revoke', async (req, res) => {
    const id = sessionId.safeParse(req.params.id)
    if (!id.success) throw new HttpError('NOT_FOUND', 'That device is not signed in to your account.')
    await revokeSession(ctx, authOf(req).user, id.data)
    res.status(204).end()
  })

  return router
}
