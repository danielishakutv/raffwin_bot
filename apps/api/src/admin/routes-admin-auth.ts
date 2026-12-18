/**
 * /admin/v1/auth/* and /admin/v1/me/*: how an admin signs in, stays signed
 * in and looks after their own account (owner: admin package, spec 4.1 and
 * 8.4). Mounted by adminRoutes on /admin/v1, after auditEveryRequest.
 *
 * Limiters (app.ts): /auth/ticket, /auth/web, /auth/reset, /auth/device and
 * the /me routes that check a password or code (/me/password,
 * /me/email/start, /me/totp) each have the strict per-IP limiter (spec
 * 8.4.4, ADM-2); the rest sit under the 300 a minute /admin/v1 limiter. Those
 * /me checks are also limited per admin (secret-guard.ts).
 *
 * Every sign-in answers with loginResponse and every /me answer with
 * callerMe (session.ts): the role's name as it reads now and the server-side
 * "protect this account" state. An admin who must enrol an authenticator
 * still reaches everything under /me and /auth/logout (requireAdmin).
 */
import { Router } from 'express'
import { adminEmailStartBody, adminEmailVerifyBody, totpConfirmBody, totpDisableBody, totpStartBody } from '@raffwin/shared/admin-web'
import type { AppContext } from '../context'
import { requestMeta } from '../http/middleware'
import * as admins from './admins'
import * as devices from './devices'
import { deviceSignInBrowser, deviceSignInTelegram } from './devices'
import { checkEmailReset, checkPasswordReset, completeEmailReset, completePasswordReset, requestEmailReset } from './password-reset'
import { adminRouteKit, idParam } from './route-helpers'
import { guardSecretCheck } from './secret-guard'
import { adminOf, callerMe, exchangeTicket, idleMinutesFor, loginResponse, logout, resumeSession } from './session'
import { confirmTotp, disableTotp, dismissPrompt, startTotp } from './totp'
import { startWebLogin, verifyWebLogin } from './web-login'

export function adminAuthRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, adminId } = adminRouteKit(ctx)
  /** The caller and their session: what the /me password and code checks are limited by (secret-guard.ts) */
  const who = (req: Parameters<typeof adminOf>[0]) => ({ adminId: adminOf(req).user.id, sessionId: adminOf(req).sessionId })

  // One-time ticket from the bot's admin sign-in + this Mini App's initData -> bearer token
  r.post('/auth/ticket', async (req, res) => {
    const login = await exchangeTicket(ctx, req)
    res.json(await loginResponse(ctx, login, 'telegram', !!login.deviceToken))
  })
  // A trusted device: in Telegram one tap (device secret + initData), in a browser the device secret + password
  r.post('/auth/device/telegram', async (req, res) => {
    const { deviceToken: _none, ...answer } = await loginResponse(ctx, await deviceSignInTelegram(ctx, req), 'telegram', true)
    res.json(answer)
  })
  r.post('/auth/device/browser', async (req, res) => {
    const { deviceToken: _none, ...answer } = await loginResponse(ctx, await deviceSignInBrowser(ctx, req), 'browser', true)
    res.json(answer)
  })

  /* Forgotten password ----------------------------------------------------------------- */

  // By email (spec 4.1): always 200 at once; the link is made and sent after the answer, so neither says who exists
  r.post('/auth/reset/request', (req, res) => {
    const meta = requestMeta(ctx, req)
    const body: unknown = req.body
    res.json({ ok: true })
    void requestEmailReset(ctx, body, meta).catch((error: unknown) => {
      ctx.log.error({ err: error, requestId: meta.requestId }, 'an admin email reset request failed after its answer went out')
    })
  })
  // Who a link is for. The old bot link carries initData from the bound Telegram account; an email link does not
  r.post('/auth/reset/check', async (req, res) => {
    const viaBot = typeof (req.body as { initData?: unknown } | undefined)?.initData === 'string'
    res.json(viaBot ? await checkPasswordReset(ctx, req) : await checkEmailReset(ctx, req))
  })
  r.post('/auth/reset/complete', async (req, res) => {
    res.json(await completeEmailReset(ctx, req))
  })
  // The old bot link's completion, kept while a bot token exists
  r.post('/auth/reset', async (req, res) => {
    res.json(await completePasswordReset(ctx, req))
  })

  /* Browser sign-in: the three secrets, then the strongest second step the admin has ----- */

  r.post('/auth/web/start', async (req, res) => {
    res.json(await startWebLogin(ctx, req))
  })
  r.post('/auth/web/verify', async (req, res) => {
    const login = await verifyWebLogin(ctx, req)
    res.json(await loginResponse(ctx, login, 'browser', !!login.deviceToken))
  })
  // Reopened Mini App with a stored token: fresh initData from the bound account carries the session on
  r.post('/auth/resume', authed, async (req, res) => {
    const { expiresAt } = await resumeSession(ctx, req)
    const token = (req.get('authorization') ?? '').slice(7).trim()
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, adminOf(req).user), admin: await callerMe(ctx, req) })
  })
  r.post('/auth/logout', authed, async (req, res) => {
    await logout(ctx, req)
    res.status(204).end()
  })

  /* My account ------------------------------------------------------------------------- */

  r.get('/me', authed, async (req, res) => {
    res.json(await callerMe(ctx, req))
  })
  // Change your own password: the current one is required; your other sessions end
  r.post('/me/password', authed, async (req, res) => {
    const body = admins.passwordBody.parse(req.body)
    await guardSecretCheck(ctx, who(req), requestMeta(ctx, req), () => admins.changeOwnPassword(ctx, adminOf(req).user.id, adminOf(req).sessionId, body))
    res.json({ ok: true })
  })
  // Your own email (spec 8.4.2): a code to the new address, a notice to the old one
  r.post('/me/email/start', authed, async (req, res) => {
    const body = adminEmailStartBody.parse(req.body)
    const meta = requestMeta(ctx, req)
    res.json(await guardSecretCheck(ctx, who(req), meta, () => admins.startOwnEmail(ctx, adminId(req), body, meta)))
  })
  r.post('/me/email/verify', authed, async (req, res) => {
    await admins.verifyOwnEmail(ctx, adminId(req), adminEmailVerifyBody.parse(req.body), requestMeta(ctx, req))
    res.json(await callerMe(ctx, req))
  })
  // An authenticator app (spec 4.1, 8.4.4): start needs the password; confirm shows the recovery codes once
  r.post('/me/totp/start', authed, async (req, res) => {
    const { password } = totpStartBody.parse(req.body)
    const meta = requestMeta(ctx, req)
    res.json(await guardSecretCheck(ctx, who(req), meta, () => startTotp(ctx, adminId(req), password, meta)))
  })
  r.post('/me/totp/confirm', authed, async (req, res) => {
    const { code } = totpConfirmBody.parse(req.body)
    const { recoveryCodes } = await confirmTotp(ctx, adminId(req), code, requestMeta(ctx, req))
    res.json({ recoveryCodes, me: await callerMe(ctx, req) })
  })
  r.post('/me/totp/disable', authed, async (req, res) => {
    const body = totpDisableBody.parse(req.body)
    const meta = requestMeta(ctx, req)
    await guardSecretCheck(ctx, who(req), meta, () => disableTotp(ctx, adminId(req), adminOf(req).sessionId, body, meta))
    res.json(await callerMe(ctx, req))
  })
  // "Not now" on the protect card; the third is the last (TOTP_REQUIRED from then on)
  r.post('/me/totp/dismiss', authed, async (req, res) => {
    await dismissPrompt(ctx, adminId(req), requestMeta(ctx, req))
    res.json(await callerMe(ctx, req))
  })
  // Your trusted devices, and taking trust away from one
  r.get('/me/devices', authed, async (req, res) => {
    res.json(await devices.listDevices(ctx, adminId(req), adminOf(req).deviceId))
  })
  r.post('/me/devices/:id/revoke', authed, async (req, res) => {
    await devices.revokeDevice(ctx, adminId(req), idParam(req))
    res.json(await devices.listDevices(ctx, adminId(req), adminOf(req).deviceId))
  })

  return r
}
