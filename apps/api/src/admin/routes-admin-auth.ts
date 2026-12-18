/**
 * /admin/v1/auth/* and /admin/v1/me/*: how an admin signs in, stays signed
 * in and looks after their own account (owner: admin package, spec 4.1 and
 * 8.4). Mounted by adminRoutes on /admin/v1, after auditEveryRequest.
 *
 * Limiters (app.ts): /auth/ticket, /auth/web, /auth/reset and /auth/device
 * each have the strict per-IP limiter (spec 8.4.4); the rest sit under the
 * 300 a minute /admin/v1 limiter.
 *
 * Today this holds the existing handlers, moved here unchanged.
 */
import { Router } from 'express'
import type { AppContext } from '../context'
import * as admins from './admins'
import * as devices from './devices'
import { deviceSignInBrowser, deviceSignInTelegram } from './devices'
import { checkPasswordReset, completePasswordReset } from './password-reset'
import { rolePermissions } from './permissions'
import { adminRouteKit, idParam, meOf, toMe } from './route-helpers'
import { adminOf, exchangeTicket, idleMinutesFor, logout, resumeSession } from './session'
import { startWebLogin, verifyWebLogin } from './web-login'

export function adminAuthRoutes(ctx: AppContext): Router {
  const r = Router()
  const { authed, adminId } = adminRouteKit(ctx)

  // One-time ticket from the bot's admin sign-in + this Mini App's initData -> bearer token
  r.post('/auth/ticket', async (req, res) => {
    const { admin, token, expiresAt, deviceToken } = await exchangeTicket(ctx, req)
    const permissions = await rolePermissions(ctx, admin.role)
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, admin), admin: toMe(admin, permissions, 'telegram', !!deviceToken), deviceToken: deviceToken ?? null })
  })
  // A trusted device: in Telegram one tap (device secret + initData), in a browser the device secret + password
  r.post('/auth/device/telegram', async (req, res) => {
    const { admin, token, expiresAt } = await deviceSignInTelegram(ctx, req)
    const permissions = await rolePermissions(ctx, admin.role)
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, admin), admin: toMe(admin, permissions, 'telegram', true) })
  })
  r.post('/auth/device/browser', async (req, res) => {
    const { admin, token, expiresAt } = await deviceSignInBrowser(ctx, req)
    const permissions = await rolePermissions(ctx, admin.role)
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, admin), admin: toMe(admin, permissions, 'browser', true) })
  })
  // Forgotten password: the one-time link the bot sent to the admin's bound Telegram + initData from that account
  r.post('/auth/reset/check', async (req, res) => {
    res.json(await checkPasswordReset(ctx, req))
  })
  r.post('/auth/reset', async (req, res) => {
    res.json(await completePasswordReset(ctx, req))
  })
  // Browser (desktop) sign-in: the same secrets, then a code the bot sends to the admin's bound Telegram
  r.post('/auth/web/start', async (req, res) => {
    res.json(await startWebLogin(ctx, req))
  })
  r.post('/auth/web/verify', async (req, res) => {
    const { admin, token, expiresAt, deviceToken } = await verifyWebLogin(ctx, req)
    const permissions = await rolePermissions(ctx, admin.role)
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, admin), admin: toMe(admin, permissions, 'browser', !!deviceToken), deviceToken: deviceToken ?? null })
  })
  // Reopened Mini App with a stored token: fresh initData from the bound account carries the session on
  r.post('/auth/resume', authed, async (req, res) => {
    const { expiresAt } = await resumeSession(ctx, req)
    const token = (req.get('authorization') ?? '').slice(7).trim()
    res.json({ token, expiresAt, idleMinutes: idleMinutesFor(ctx, adminOf(req).user), admin: meOf(req) })
  })
  r.post('/auth/logout', authed, async (req, res) => {
    await logout(ctx, req)
    res.status(204).end()
  })
  r.get('/me', authed, (req, res) => {
    res.json(meOf(req))
  })
  // Change your own password: the current one is required; your other sessions end
  r.post('/me/password', authed, async (req, res) => {
    await admins.changeOwnPassword(ctx, adminOf(req).user.id, adminOf(req).sessionId, admins.passwordBody.parse(req.body))
    res.json({ ok: true })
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
