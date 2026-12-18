/**
 * /v1 routes for the player app. Each handler: parse with the shared schema,
 * call a service, return the shared shape. Errors go to errorHandler.
 *
 * Per-package router files, each mounted here on its own path:
 *
 *   /v1/auth     routes-auth.ts     player auth package (sign-up, sign-in, refresh, logout)
 *   /v1/account  routes-account.ts  player auth package (contact, password, sessions)
 *   /v1/public   routes-public.ts   player auth package (no sign-in needed)
 *   /v1/inbox    routes-inbox.ts    messaging package
 *   /v1/topup    routes-topup.ts    payments package (the webhook: paystack-webhook.ts)
 *
 * Rate limiters are mounted in app.ts, before this router.
 */
import { Router } from 'express'
import { z } from 'zod'
import {
  contactPrefsBody,
  cursorQuery,
  enterRaffleBody,
  eventsBody,
  profilePatchBody,
  kycBody,
  phoneBody,
  recipientQuery,
  redeemVoucherBody,
  remindersBody,
  transferBody,
  usernameQuery,
} from '@raffwin/shared/schemas'
import { validateUsername } from '@raffwin/shared'
import type { Request } from 'express'
import type { AppContext } from '../context'
import { HttpError } from '../lib/http-error'
import * as account from '../services/account'
import { recordEvents } from '../services/analytics'
import * as entryService from '../services/entries'
import { readMedia } from '../services/media'
import { recentTransactions } from '../services/ledger'
import * as raffles from '../services/raffles'
import { currentQuote, toRateQuote } from '../services/rates'
import * as referrals from '../services/referrals'
import * as streak from '../services/streak'
import * as transfers from '../services/transfers'
import { redeemVoucher } from '../services/vouchers'
import { ADMIN_RESET_CALLBACK, masterPrompt, startAdminSignIn } from '../bot/admin-login'
import { masterHashOf } from '../admin/password-reset'
import { authOf, requestMeta, requireAuth } from './middleware'
import { accountRoutes } from './routes-account'
import { authRoutes } from './routes-auth'
import { inboxRoutes } from './routes-inbox'
import { publicRoutes } from './routes-public'
import { topupRoutes } from './routes-topup'

export function v1Routes(ctx: AppContext): Router {
  const router = Router()
  const authed = requireAuth(ctx)
  const me = (req: Request) => authOf(req).user

  /* Each package's router file (see the list at the top) ---------------- */

  router.use('/auth', authRoutes(ctx))
  router.use('/account', accountRoutes(ctx))
  router.use('/public', publicRoutes(ctx))
  router.use('/inbox', inboxRoutes(ctx))
  router.use('/topup', topupRoutes(ctx))

  /* Account --------------------------------------------------------------- */

  router.get('/bootstrap', authed, async (req, res) => {
    res.json(await account.bootstrap(ctx, me(req)))
  })

  router.get('/username-available', authed, async (req, res) => {
    const { username } = usernameQuery.parse(req.query)
    const normalised = username.trim().toLowerCase()
    if (validateUsername(normalised)) {
      res.json({ available: false })
      return
    }
    res.json({ available: await account.isUsernameAvailable(ctx, normalised, me(req).id) })
  })

  // KYC: name, Telegram-verified phone and the motor park to deliver prizes to
  router.put('/kyc', authed, async (req, res) => {
    res.json(await account.saveKyc(ctx, me(req), kycBody.parse(req.body), requestMeta(ctx, req)))
  })

  // The phone alone, from Telegram's signed contact share (onboarding step, or later)
  router.put('/phone', authed, async (req, res) => {
    const { contactProof } = phoneBody.parse(req.body)
    res.json(await account.savePhone(ctx, me(req), contactProof, requestMeta(ctx, req)))
  })

  router.post('/onboarding/complete', authed, async (req, res) => {
    res.json(await account.completeOnboarding(ctx, me(req)))
  })

  router.get('/profile', authed, async (req, res) => {
    res.json(await account.getProfile(ctx, me(req)))
  })

  router.patch('/profile', authed, async (req, res) => {
    res.json(await account.updateProfile(ctx, me(req), profilePatchBody.parse(req.body)))
  })

  router.put('/profile/contact-prefs', authed, async (req, res) => {
    res.json(await account.updateContactPrefs(ctx, me(req), contactPrefsBody.parse(req.body)))
  })

  // Bot reminders and come-back offers on or off
  router.put('/profile/reminders', authed, async (req, res) => {
    const { on } = remindersBody.parse(req.body)
    res.json(await account.updateReminders(ctx, me(req), on))
  })

  /* Rate, raffles, entries, wallet history -------------------------------- */

  router.get('/rate', authed, async (_req, res) => {
    res.json(toRateQuote(await currentQuote(ctx.db, ctx.now())))
  })

  // Polled every few seconds by the app: counts, balance and raffle states without a refresh
  router.get('/live', authed, async (req, res) => {
    res.set('cache-control', 'no-store')
    res.json(await raffles.liveSnapshot(ctx.db, me(req), ctx.now(), { cache: ctx.cache, basePollMs: ctx.config.LIVE_POLL_MS }))
  })

  // Raffle photos: public, because an <img> carries no token. Ids are random uuids.
  router.get('/media/:id', async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id)
    const found = id.success ? await readMedia(ctx, id.data) : null
    if (!found) throw new HttpError('NOT_FOUND', 'No such image.')
    res.set({
      'Content-Type': found.mime,
      'Content-Length': String(found.bytes.length),
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: `"${found.sha256.slice(0, 32)}"`,
      // Served on the API; the app may sit on another origin during development
      'Cross-Origin-Resource-Policy': 'cross-origin',
    })
    res.end(found.bytes)
  })

  router.get('/raffles', authed, async (req, res) => {
    res.json(await raffles.listForPlayer(ctx.db, me(req).id, ctx.now(), ctx.cache))
  })

  router.get('/raffles/:id', authed, async (req, res) => {
    const id = z.string().uuid().safeParse(req.params.id)
    if (!id.success) throw new HttpError('NOT_FOUND', 'That raffle no longer exists.')
    res.json(await raffles.getForPlayer(ctx.db, id.data))
  })

  router.post('/entries', authed, async (req, res) => {
    res.status(201).json(await entryService.enterRaffle(ctx, me(req), enterRaffleBody.parse(req.body)))
  })

  router.get('/entries', authed, async (req, res) => {
    res.json(await raffles.entriesForPlayer(ctx.db, me(req).id))
  })

  router.get('/transactions', authed, async (req, res) => {
    res.json(await recentTransactions(ctx.db, me(req).id))
  })

  /* Daily streak and Send Raffs (feature switches: FEATURE_OFF when off) - */

  router.get('/streak', authed, async (req, res) => {
    res.json(await streak.getStreak(ctx, me(req)))
  })

  router.post('/streak/claim', authed, async (req, res) => {
    res.json(await streak.claimStreak(ctx, me(req)))
  })

  router.get('/transfers/limits', authed, async (req, res) => {
    res.json(await transfers.getLimits(ctx, me(req)))
  })

  router.get('/transfers/recipient', authed, async (req, res) => {
    const { username } = recipientQuery.parse(req.query)
    res.json(await transfers.findRecipient(ctx, me(req), username))
  })

  router.post('/transfers', authed, async (req, res) => {
    res.status(201).json(await transfers.sendRaffs(ctx, me(req), transferBody.parse(req.body)))
  })

  /* Analytics ----------------------------------------------------------- */

  // What players do in the app, for the admin Analytics tab (services/analytics.ts)
  router.post('/events', authed, async (req, res) => {
    const { events } = eventsBody.parse(req.body)
    res.json(await recordEvents(ctx, me(req).id, events))
  })

  /* Vouchers ------------------------------------------------------------ */

  router.post('/vouchers/redeem', authed, async (req, res) => {
    const { code } = redeemVoucherBody.parse(req.body)
    res.json(await redeemVoucher(ctx, me(req).id, code, requestMeta(ctx, req)))
  })

  /* Admin sign-in from the app ------------------------------------------ */

  // The Admin card's button: the bot then asks this account for the master password in the chat
  router.post('/admin-signin', authed, async (req, res) => {
    const user = me(req)
    // The bot sign-in runs in the Telegram chat: an account made on the web has none
    const chatId = user.telegramId
    if (chatId === null) throw new HttpError('FORBIDDEN', 'This account is not an admin.')
    if (!(await masterHashOf(ctx))) throw new HttpError('NOT_READY', 'Admin sign-in is not set up on this server.')
    if (!(await account.isAdminAccount(ctx, user))) throw new HttpError('FORBIDDEN', 'This Telegram account is not an admin.')
    // In a private chat with the bot, the chat id is the user's Telegram id
    const started = await startAdminSignIn(ctx, chatId, chatId, 'app')
    if (started === 'locked') throw new HttpError('RATE_LIMITED', 'Too many failed admin sign-ins. Try again in an hour.')
    if (!ctx.sendTelegram) throw new HttpError('NOT_READY', 'The bot cannot send messages from this server.')
    try {
      await ctx.sendTelegram(chatId, masterPrompt(ctx.config), { buttons: [[{ text: 'Forgot a password?', callbackData: ADMIN_RESET_CALLBACK }]] })
    } catch (error) {
      ctx.log.warn({ err: error, telegramId: user.telegramId }, 'admin sign-in prompt not delivered')
      throw new HttpError('SERVER_ERROR', 'The bot could not message you. Open the bot chat, press Start, then try again.')
    }
    res.json({ ok: true })
  })

  /* Referrals ------------------------------------------------------------- */

  router.get('/referrals/summary', authed, async (req, res) => {
    res.json(await referrals.summary(ctx, me(req)))
  })

  router.get('/referrals/people', authed, async (req, res) => {
    res.json(await referrals.people(ctx, me(req), cursorQuery.parse(req.query)))
  })

  router.get('/referrals/earnings', authed, async (req, res) => {
    res.json(await referrals.earnings(ctx, me(req), cursorQuery.parse(req.query)))
  })

  return router
}
