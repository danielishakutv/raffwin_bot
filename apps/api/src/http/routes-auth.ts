/**
 * /v1/auth: how a player gets and keeps a session (owner: player auth
 * package, spec 1.4 and 8.1). Mounted by v1Routes at /v1/auth.
 *
 * Limiters (app.ts, spec 8.1.1): the strict per-IP limiter covers
 * /signup, /login, /reset, /claim, /code and /telegram; /refresh and /logout
 * sit only under the 300 a minute /v1 limiter, because every open tab
 * refreshes on its own. The code limits that matter (per destination, per
 * IP hash, per day) are in the database (services/web-auth/limits.ts).
 *
 * Sessions: the body carries the access token only; the refresh token goes
 * in the httpOnly rw_rt cookie (lib/cookies.ts), read by /refresh and
 * /logout, which also need X-Raffwin: 1 and an Origin of ours.
 *
 * Every start route (sign-up, reset, claim, resend) answers first and sends its message after
 * (afterResponse), so the time an answer takes says nothing about whether
 * the identifier has an account (spec 8.1.6).
 */
import { Router, type Request, type Response } from 'express'
import { CSRF_HEADER } from '@raffwin/shared'
import { telegramAuthBody } from '@raffwin/shared/schemas'
import {
  claimCheckBody,
  claimCompleteBody,
  codeResendBody,
  loginBody,
  resetStartBody,
  resetVerifyBody,
  signupStartBody,
  signupVerifyBody,
} from '@raffwin/shared/web-auth'
import type { AppContext } from '../context'
import { clearRefreshCookie, readRefreshCookie, refreshCookie } from '../lib/cookies'
import { HttpError } from '../lib/http-error'
import * as auth from '../services/auth'
import { resendChallenge, type StartedChallenge } from '../services/web-auth/challenges'
import { claimCheck, claimComplete, type SessionOrChallenge } from '../services/web-auth/claim'
import { afterResponse } from '../services/web-auth/delivery'
import { login } from '../services/web-auth/login'
import { resetStart, resetVerify } from '../services/web-auth/reset'
import { checkCookieRequest, issued, type IssuedSession } from '../services/web-auth/sessions'
import { signupStart, signupVerify } from '../services/web-auth/signup'
import { requestMeta } from './middleware'

/** Answers with a session: the access token in the body (plus `extra`), the refresh token as the cookie */
export function sendSession(ctx: AppContext, res: Response, session: IssuedSession, extra: Record<string, unknown> = {}, status = 200): void {
  if (session.cookie) res.setHeader('Set-Cookie', refreshCookie(ctx.config, session.cookie.token, session.cookie.expiresAt, ctx.now()))
  res.status(status).json({ ...session.body, ...extra })
}

/** Answers with the Challenge, then sends its message */
export function sendChallenge(ctx: AppContext, res: Response, started: StartedChallenge, label: string): void {
  res.json(started.challenge)
  afterResponse(ctx, label, started.deliver)
}

/** A session or, when a contact must be verified first, a Challenge */
export function sendSessionOrChallenge(ctx: AppContext, res: Response, outcome: SessionOrChallenge, label: string): void {
  if (outcome.kind === 'session') sendSession(ctx, res, outcome.session)
  else sendChallenge(ctx, res, outcome.started, label)
}

function cookieHeaders(req: Request) {
  return { marker: req.get(CSRF_HEADER), origin: req.get('origin'), host: req.get('host') }
}

export function authRoutes(ctx: AppContext): Router {
  const router = Router()

  router.post('/signup/start', async (req, res) => {
    const body = signupStartBody.parse(req.body)
    sendChallenge(ctx, res, await signupStart(ctx, body, requestMeta(ctx, req)), 'signup code')
  })

  router.post('/signup/verify', async (req, res) => {
    const { session, result } = await signupVerify(ctx, signupVerifyBody.parse(req.body), requestMeta(ctx, req))
    sendSession(ctx, res, session, result)
  })

  router.post('/code/resend', async (req, res) => {
    const { challengeId } = codeResendBody.parse(req.body)
    sendChallenge(ctx, res, await resendChallenge(ctx, challengeId, requestMeta(ctx, req)), 'resent code')
  })

  router.post('/login', async (req, res) => {
    sendSession(ctx, res, await login(ctx, loginBody.parse(req.body), requestMeta(ctx, req)))
  })

  router.post('/reset/start', async (req, res) => {
    const body = resetStartBody.parse(req.body)
    sendChallenge(ctx, res, await resetStart(ctx, body, requestMeta(ctx, req)), 'reset code')
  })

  router.post('/reset/verify', async (req, res) => {
    sendSession(ctx, res, await resetVerify(ctx, resetVerifyBody.parse(req.body), requestMeta(ctx, req)))
  })

  router.post('/claim/check', async (req, res) => {
    res.json(await claimCheck(ctx, claimCheckBody.parse(req.body), requestMeta(ctx, req)))
  })

  router.post('/claim/complete', async (req, res) => {
    const outcome = await claimComplete(ctx, claimCompleteBody.parse(req.body), requestMeta(ctx, req))
    sendSessionOrChallenge(ctx, res, outcome, 'claim contact code')
  })

  // Telegram-era accounts opened inside Telegram (spec 1.5 path 3); TELEGRAM_LOGIN decides who may
  router.post('/telegram', async (req, res) => {
    const { initData } = telegramAuthBody.parse(req.body)
    const { tokens, needsPassword } = await auth.loginWithInitData(ctx, initData, requestMeta(ctx, req))
    sendSession(ctx, res, issued(tokens), { needsPassword })
  })

  router.post('/refresh', async (req, res) => {
    const meta = requestMeta(ctx, req)
    await checkCookieRequest(ctx, cookieHeaders(req), meta)
    const token = readRefreshCookie(req.get('cookie'))
    if (!token) {
      res.setHeader('Set-Cookie', clearRefreshCookie(ctx.config))
      throw new HttpError('AUTH_INVALID', 'Sign in again.')
    }
    try {
      const out = await auth.refreshSession(ctx, token, meta)
      sendSession(ctx, res, { body: { accessToken: out.accessToken, accessTokenExpiresAt: out.accessTokenExpiresAt }, cookie: out.refresh })
    } catch (error) {
      // A dead token signs the app out (spec 8.1.4); the browser should stop sending it
      if (error instanceof HttpError && (error.code === 'AUTH_INVALID' || error.code === 'AUTH_EXPIRED')) {
        res.setHeader('Set-Cookie', clearRefreshCookie(ctx.config))
      }
      throw error
    }
  })

  /**
   * Ends this device: the family of the cookie's session and of the bearer's.
   * Always 204 and the cookie cleared, so signing out can never fail for the
   * player; a missing or stale token simply has nothing left to end.
   */
  router.post('/logout', async (req, res) => {
    await checkCookieRequest(ctx, cookieHeaders(req), requestMeta(ctx, req))
    const cookie = readRefreshCookie(req.get('cookie'))
    if (cookie) await auth.logoutByRefreshToken(ctx, cookie)
    const header = req.get('authorization') ?? ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (bearer) {
      const verified = await ctx.tokens.verify(bearer)
      if (verified.ok) await auth.logout(ctx, verified.claims.sessionId)
    }
    res.setHeader('Set-Cookie', clearRefreshCookie(ctx.config))
    res.status(204).end()
  })

  return router
}
