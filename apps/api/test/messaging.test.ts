/**
 * Messaging on every channel (spec 3, 8.3): who enqueue reaches and how,
 * what each channel shows (renderFor), the inbox, the SMS and email sender
 * loop, broadcasts with their preview and the claim-link placeholder, the
 * admin integrations routes, admin alert delivery, and the moved bot.
 *
 * A schema of its own: the sender loop works every due row in the schema, the
 * integrations rows are global, and broadcast counts must be this file's own.
 * Every provider is a fake (ctx.channels) or the local stub server below.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { and, desc, eq } from 'drizzle-orm'
import type { Transformer } from 'grammy'
import { pino } from 'pino'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { maskPhone } from '@raffwin/shared'
import { CLAIM_LINK_PLACEHOLDER, DEFAULT_EMAIL_KINDS, DEFAULT_SMS_KINDS, type BroadcastPreview, type InboxPage } from '@raffwin/shared/messaging'
import { hashPassword, issueTicket } from '../src/admin/session'
import { createBot, MOVE_HEADLINE } from '../src/bot/bot'
import { masterPrompt } from '../src/bot/admin-login'
import { TEST_SENDS_PER_HOUR } from '../src/admin/messages'
import { accountClaimTokens, adminUsers, auditLog, notifications, outboundMessages, settings, users, type UserRow } from '../src/db/schema'
import { newReferralCode } from '../src/lib/crypto'
import { hashPlayerPassword } from '../src/lib/password-hash'
import { paystackTestHooks } from '../src/providers/paystack'
import { raiseAdminAlert } from '../src/services/admin-alerts'
import { saveIntegration } from '../src/services/integrations'
import { claimLinkUrl, liveClaimLinks } from '../src/services/messaging/claim-links'
import { CHANNEL_PAUSE_KEYS, sendOutboundOnce } from '../src/services/messaging/outbound-loop'
import { renderFor } from '../src/services/messaging/render'
import { unsubscribeUserId } from '../src/services/messaging/unsubscribe'
import { createBroadcast, enqueue, fanOutOnce, sendPendingOnce } from '../src/services/notify'
import { getAllSettings, putSetting } from '../src/services/settings'
import { BOT_TOKEN, initData, isolatedSchema, nigerianPhone, telegramId, testApp, uniqueUsername } from './helpers'

/* A local stand-in for Paystack's balance call (the integrations test button) */
const stubSeen: { path: string; authorization: string | undefined }[] = []
const stub: Server = createServer((req, res) => {
  stubSeen.push({ path: req.url ?? '', authorization: req.headers.authorization })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ status: true, message: 'Balances retrieved', data: [{ currency: 'NGN', balance: 123456 }] }))
})
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))
const stubOrigin = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
afterAll(async () => {
  stub.closeAllConnections()
  await new Promise<void>((resolve) => stub.close(() => resolve()))
})

const APP_URL = 'https://raffwintest.example/'
const schema = await isolatedSchema('messaging')
const app = testApp({ PUBLIC_APP_URL: APP_URL }, { schema })
// The Paystack client has a fixed address; only this vitest-only hook points it at the stub
paystackTestHooks.setBaseUrl(stubOrigin)
afterAll(() => paystackTestHooks.setBaseUrl(null))
const { ctx, db, http, clock, sms, email } = app

/* Fixtures --------------------------------------------------------------------------- */

interface PlayerOpts {
  telegram?: boolean
  password?: boolean
  phone?: boolean
  email?: boolean
  contactEmail?: boolean
  blocked?: boolean
  optedOut?: boolean
}

/** A player row written directly: legacy (Telegram id) or web, with exactly the contacts asked for */
async function player(o: PlayerOpts): Promise<UserRow> {
  const now = new Date(ctx.now())
  const phone = o.phone ? nigerianPhone() : null
  const mail = o.email ? `p.${randomBytes(5).toString('hex')}@example.com` : null
  const [row] = await db
    .insert(users)
    .values({
      telegramId: o.telegram ? telegramId() : null,
      username: uniqueUsername('m'),
      fullName: 'Ada Obi',
      referralCode: newReferralCode(),
      phone,
      phoneVerifiedAt: phone ? now : null,
      email: mail,
      emailVerifiedAt: mail ? now : null,
      contactEmail: o.contactEmail ?? false,
      passwordHash: o.password ? await hashPlayerPassword(`pw-${randomUUID()}`) : null,
      passwordSetAt: o.password ? now : null,
      botBlockedAt: o.blocked ? now : null,
      remindersOptOutAt: o.optedOut ? now : null,
      signupChannel: o.telegram ? 'telegram' : phone ? 'phone' : 'email',
      signedUpAt: now,
      lastSeenAt: now,
    })
    .returning()
  if (!row) throw new Error('player insert failed')
  return row
}

async function channelsOf(userId: string, dedupeKey: string) {
  const rows = await db
    .select({ channel: notifications.channel, destination: notifications.destination, status: notifications.status })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.dedupeKey, dedupeKey)))
  return rows.map((r) => r.channel).sort()
}

async function rowOf(userId: string, dedupeKey: string, channel: 'telegram' | 'inapp' | 'sms' | 'email') {
  const [row] = await db
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.dedupeKey, dedupeKey), eq(notifications.channel, channel)))
  return row
}

/** A signed-in admin (Telegram ticket, as the Mini App admin does), with an optional verified email */
async function admin(role = 'super_admin', opts: { email?: string } = {}) {
  const tg = telegramId()
  const [row] = await db
    .insert(adminUsers)
    .values({
      telegramId: tg,
      telegramUsername: `tg${tg}`,
      username: `a${tg}`,
      name: `Admin ${tg}`,
      role,
      passwordHash: await hashPassword('admin-pw'),
      email: opts.email ?? null,
      emailVerifiedAt: opts.email ? new Date() : null,
    })
    .returning()
  const ticket = await issueTicket(ctx, row!.id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { row: row!, tg, auth: { authorization: `Bearer ${res.body.token as string}` } }
}

const meta = { ipHash: 'iphash-messaging', userAgent: 'vitest', requestId: randomUUID(), route: 'test' }
const key = () => `m:${randomUUID()}`
const pass = () => sendOutboundOnce(ctx, { gapMs: 0 })

beforeEach(() => {
  sms.sent.length = 0
  email.sent.length = 0
})

/* Routing (spec 3.3, 8.3.2) -------------------------------------------------------------- */

describe('enqueue: one row per channel that reaches the player', () => {
  it('a legacy player who has not set a password: Telegram, the inbox, and a text for a win', async () => {
    const p = await player({ telegram: true, phone: true })
    const win = key()
    expect(await enqueue(db, { userId: p.id, kind: 'raffle_won', text: '<b>You won</b>\n\nA phone.', dedupeKey: win })).toBe('queued')
    expect(await channelsOf(p.id, win)).toEqual(['inapp', 'sms', 'telegram'])
    expect(await rowOf(p.id, win, 'sms')).toMatchObject({ destination: p.phone, status: 'pending' })
    // The inbox copy is delivered the moment it is written
    expect(await rowOf(p.id, win, 'inapp')).toMatchObject({ status: 'sent' })

    // A credit is not a text-message kind, and this player has no email
    const credit = key()
    expect(await enqueue(db, { userId: p.id, kind: 'credit', text: 'x', dedupeKey: credit })).toBe('queued')
    expect(await channelsOf(p.id, credit)).toEqual(['inapp', 'telegram'])
    expect(await enqueue(db, { userId: p.id, kind: 'credit', text: 'x', dedupeKey: credit })).toBe('duplicate')
  })

  it('a legacy player who claimed the account: no more Telegram, the web channels instead', async () => {
    const p = await player({ telegram: true, password: true, phone: true })
    const win = key()
    await enqueue(db, { userId: p.id, kind: 'raffle_won', text: 'won', dedupeKey: win })
    expect(await channelsOf(p.id, win)).toEqual(['inapp', 'sms'])
  })

  it('a web player with a phone only, and one with an email', async () => {
    const phoneOnly = await player({ phone: true })
    const k1 = key()
    await enqueue(db, { userId: phoneOnly.id, kind: 'raffle_won', text: 'won', dedupeKey: k1 })
    expect(await channelsOf(phoneOnly.id, k1)).toEqual(['inapp', 'sms'])
    const k2 = key()
    await enqueue(db, { userId: phoneOnly.id, kind: 'credit', text: 'credit', dedupeKey: k2 })
    expect(await channelsOf(phoneOnly.id, k2)).toEqual(['inapp'])

    const withEmail = await player({ email: true })
    const k3 = key()
    await enqueue(db, { userId: withEmail.id, kind: 'credit', text: 'credit', dedupeKey: k3 })
    expect(await channelsOf(withEmail.id, k3)).toEqual(['email', 'inapp'])
    expect((await rowOf(withEmail.id, k3, 'email'))?.destination).toBe(withEmail.email)
  })

  it('marketing: email only with contact_email on, never a text; a reminder never in the inbox', async () => {
    await putSetting(db, 'messaging.email_kinds', [...new Set([...DEFAULT_EMAIL_KINDS, 'comeback' as const])], null)
    await putSetting(db, 'messaging.sms_kinds', ['raffle_won', 'comeback'], null)
    try {
      const off = await player({ email: true, phone: true })
      const on = await player({ email: true, phone: true, contactEmail: true })
      const k1 = key()
      const k2 = key()
      await enqueue(db, { userId: off.id, kind: 'comeback', text: 'come back', dedupeKey: k1 })
      await enqueue(db, { userId: on.id, kind: 'comeback', text: 'come back', dedupeKey: k2 })
      expect(await channelsOf(off.id, k1)).toEqual(['inapp'])
      // sms_kinds lists it, but marketing never goes by text message
      expect(await channelsOf(on.id, k2)).toEqual(['email', 'inapp'])
    } finally {
      await putSetting(db, 'messaging.email_kinds', [...DEFAULT_EMAIL_KINDS], null)
      await putSetting(db, 'messaging.sms_kinds', [...DEFAULT_SMS_KINDS], null)
    }

    const legacy = await player({ telegram: true })
    const r = key()
    await enqueue(db, { userId: legacy.id, kind: 'reminder', text: 'hi', dedupeKey: r })
    expect(await channelsOf(legacy.id, r)).toEqual(['telegram'])
    // A web player gets a reminder by email when they allow news by email (the default kinds list it), never in the inbox
    const web = await player({ email: true, contactEmail: true })
    const w = key()
    expect(await enqueue(db, { userId: web.id, kind: 'reminder', text: 'hi', dedupeKey: w })).toBe('queued')
    expect(await channelsOf(web.id, w)).toEqual(['email'])
    // One who does not: nothing at all
    const quiet = await player({ email: true })
    expect(await enqueue(db, { userId: quiet.id, kind: 'reminder', text: 'hi', dedupeKey: key() })).toBe('unreachable')
  })

  it('blocked the bot: no Telegram row; no such player: unreachable', async () => {
    const p = await player({ telegram: true, blocked: true })
    const k = key()
    expect(await enqueue(db, { userId: p.id, kind: 'credit', text: 'x', dedupeKey: k })).toBe('queued')
    expect(await channelsOf(p.id, k)).toEqual(['inapp'])
    expect(await enqueue(db, { userId: randomUUID(), kind: 'credit', text: 'x' })).toBe('unreachable')
  })
})

/* What each channel shows (renderFor) ----------------------------------------------------- */

describe('renderFor', () => {
  const input = {
    html: '<b>You won Tecno Spark 20</b>\n\nThe prize is &#8358;150,000 &amp; delivery is free. <a href="https://raffwintest.example/#/wallet">Wallet</a>',
    buttons: [[{ text: 'Reminders off', callbackData: 'reminders:off' }], [{ text: 'See my prize', webApp: 'https://raffwintest.example/#/raffles/abc' }]],
  }

  it('the inbox: title from the bold line, plain body, an in-app path', () => {
    expect(renderFor('inapp', input, { appUrl: APP_URL })).toEqual({
      channel: 'inapp',
      title: 'You won Tecno Spark 20',
      body: 'The prize is &#8358;150,000 & delivery is free. Wallet (https://raffwintest.example/#/wallet)',
      link: '/raffles/abc',
    })
    expect(renderFor('inapp', { title: 'Stored', html: 'Body', link: '/wallet' }).link).toBe('/wallet')
  })

  it('SMS: plain, GSM-safe, one link, cut to three pages with the link kept', () => {
    const r = renderFor('sms', { title: 'Hello', html: 'Win ₦500 ’today’', link: '/raffles/x' }, { appUrl: APP_URL })
    expect(r.text).toBe("Hello\nWin N500 'today'\nhttps://raffwintest.example/raffles/x")
    expect(r.pages).toBe(1)
    const long = renderFor('sms', { html: 'word '.repeat(200), link: '/wallet' }, { appUrl: APP_URL })
    expect(long.pages).toBe(3)
    expect(long.text).toMatch(/\.\.\.\nhttps:\/\/raffwintest\.example\/wallet$/)
    // Callback buttons do nothing outside Telegram: dropped
    expect(renderFor('sms', input, { appUrl: APP_URL }).text).not.toContain('Reminders off')
  })

  it('email: the shared template, the subject, one button, the footer, and an unsubscribe link only when given', () => {
    const plain = renderFor('email', input, { appUrl: APP_URL })
    expect(plain.subject).toBe('You won Tecno Spark 20')
    expect(plain.html).toContain('Raffle <span style="color:#facc15;">Win</span>')
    expect(plain.html).toContain('href="https://raffwintest.example/#/raffles/abc"')
    expect(plain.html).toContain('You get this because you have a Raffle Win account.')
    expect(plain.html).not.toContain('Stop these emails')
    expect(plain.text).toContain('See my prize: https://raffwintest.example/#/raffles/abc')
    const marketing = renderFor('email', { ...input, subject: 'Come back' }, { appUrl: APP_URL, unsubscribeUrl: 'https://raffwintest.example/api/v1/public/unsubscribe?u=x' })
    expect(marketing.subject).toBe('Come back')
    expect(marketing.html).toContain('Stop these emails')
    expect(marketing.text).toContain('Stop these emails: https://raffwintest.example/api/v1/public/unsubscribe?u=x')
  })

  it('Telegram: as stored', () => {
    expect(renderFor('telegram', input)).toEqual({ channel: 'telegram', html: input.html, buttons: input.buttons })
  })
})

/* The inbox (spec 3.4) ------------------------------------------------------------------------ */

describe('GET /v1/inbox and POST /v1/inbox/read', () => {
  it('pages newest first, counts unread, marks read (only the caller’s own), hides what is not due yet', async () => {
    const p = await player({ phone: true })
    const other = await player({ phone: true })
    const tokens = await (await import('../src/services/auth')).createSession(ctx, p.id, randomUUID(), meta)
    const as = (req: ReturnType<typeof http.get>) => req.set('authorization', `Bearer ${tokens.accessToken}`)
    for (let i = 1; i <= 5; i++) {
      await enqueue(db, { userId: p.id, kind: 'credit', title: `Credit ${i}`, text: `<b>Credit ${i}</b>\n\nYou got ${i} Raffs.`, link: '/wallet', dedupeKey: `inbox:${i}` })
      clock.advance(1)
    }
    // Not shown before its time
    await enqueue(db, { userId: p.id, kind: 'credit', title: 'Later', text: 'later', notBefore: new Date(ctx.now() + 3_600_000), dedupeKey: 'inbox:later' })
    await enqueue(db, { userId: other.id, kind: 'credit', title: 'Theirs', text: 'theirs', dedupeKey: 'inbox:theirs' })

    const first = await as(http.get('/v1/inbox?limit=2'))
    expect(first.status).toBe(200)
    expect(first.headers['cache-control']).toBe('no-store')
    const page1 = first.body as InboxPage
    expect(page1.items.map((i) => i.title)).toEqual(['Credit 5', 'Credit 4'])
    expect(page1.items[0]).toMatchObject({ kind: 'credit', body: 'You got 5 Raffs.', link: '/wallet', readAt: null })
    expect(page1.unread).toBe(5)
    const page2 = (await as(http.get(`/v1/inbox?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`))).body as InboxPage
    expect(page2.items.map((i) => i.title)).toEqual(['Credit 3', 'Credit 2'])
    const page3 = (await as(http.get(`/v1/inbox?limit=2&cursor=${encodeURIComponent(page2.nextCursor!)}`))).body as InboxPage
    expect(page3.items.map((i) => i.title)).toEqual(['Credit 1'])
    expect(page3.nextCursor).toBeNull()
    expect((await as(http.get('/v1/inbox?cursor=not-a-cursor'))).status).toBe(400)

    // Another player's id in the list is ignored
    const [theirs] = await db.select({ id: notifications.id }).from(notifications).where(and(eq(notifications.userId, other.id), eq(notifications.channel, 'inapp')))
    const read = await as(http.post('/v1/inbox/read')).send({ ids: [page1.items[0]!.id, theirs!.id] })
    expect(read.status).toBe(200)
    expect(read.body).toEqual({ unread: 4 })
    // The live poll carries the same count, so the bell updates without a second request
    const live = await as(http.get('/v1/live'))
    expect(live.status).toBe(200)
    expect(live.body.unreadInbox).toBe(4)
    const [still] = await db.select({ readAt: notifications.readAt }).from(notifications).where(eq(notifications.id, theirs!.id))
    expect(still?.readAt).toBeNull()

    expect((await as(http.post('/v1/inbox/read')).send({})).body).toEqual({ unread: 0 })
    // The later one appears, unread, once its time comes
    clock.advance(3_700)
    const later = (await as(http.get('/v1/inbox?limit=1'))).body as InboxPage
    expect(later.items[0]?.title).toBe('Later')
    expect(later.unread).toBe(1)
    clock.advance(-3_700)

    expect((await http.get('/v1/inbox')).status).toBe(401)
  })
})

/* The SMS and email sender loop (spec 3.1, 3.7) ------------------------------------------------- */

describe('sendOutboundOnce: player texts and emails', () => {
  it('sends, records the provider id and units, and renders for the channel', async () => {
    const p = await player({ phone: true, email: true })
    const k = key()
    await enqueue(db, { userId: p.id, kind: 'raffle_won', title: 'You won', text: '<b>You won</b>\n\nA phone.', link: '/raffles/x', dedupeKey: k })
    const counts = await pass()
    expect(counts.sent).toBeGreaterThanOrEqual(2)
    expect(sms.last(p.phone!)?.text).toBe('You won\nA phone.\nhttps://raffwintest.example/raffles/x')
    const mail = email.last(p.email!)
    expect(mail).toMatchObject({ subject: 'You won', toName: 'Ada Obi', purpose: 'raffle_won' })
    // Not marketing: no unsubscribe link
    expect(mail?.html).not.toContain('Stop these emails')
    expect(await rowOf(p.id, k, 'sms')).toMatchObject({ status: 'sent', units: 1, providerMessageId: expect.stringMatching(/^fake-sms-/) })
    expect(await rowOf(p.id, k, 'email')).toMatchObject({ status: 'sent', providerMessageId: expect.stringMatching(/^fake-email-/) })
  })

  it('a wrong number fails for good; a provider outage retries later; a contact changed since is skipped', async () => {
    const bad = await player({ phone: true })
    const down = await player({ phone: true })
    const moved = await player({ phone: true })
    const [k1, k2, k3] = [key(), key(), key()]
    for (const [u, k] of [
      [bad, k1],
      [down, k2],
      [moved, k3],
    ] as const)
      await enqueue(db, { userId: u.id, kind: 'raffle_won', text: 'won', dedupeKey: k })
    sms.failFor(bad.phone!, 'bad_destination', 'Termii cannot deliver to this number')
    sms.failFor(down.phone!, 'unreachable', 'Termii had a problem (503).')
    await db.update(users).set({ phone: nigerianPhone() }).where(eq(users.id, moved.id))
    await pass()
    expect(await rowOf(bad.id, k1, 'sms')).toMatchObject({ status: 'failed', error: 'Termii cannot deliver to this number' })
    const retry = await rowOf(down.id, k2, 'sms')
    expect(retry).toMatchObject({ status: 'pending', attempts: 1 })
    expect(retry!.notBefore.getTime()).toBeGreaterThan(ctx.now() + 50_000)
    expect(await rowOf(moved.id, k3, 'sms')).toMatchObject({ status: 'skipped', error: 'contact changed' })
  })

  it('a slow-down pauses that channel only, and returns the rest of the batch without counting the attempt', async () => {
    const a = await player({ phone: true, email: true })
    const b = await player({ phone: true })
    const [ka, kb] = [key(), key()]
    await enqueue(db, { userId: a.id, kind: 'raffle_won', text: 'won a', dedupeKey: ka })
    await enqueue(db, { userId: b.id, kind: 'raffle_won', text: 'won b', dedupeKey: kb })
    sms.failNext('rate_limited', 'Termii asked us to slow down.')
    await pass()
    const [pause] = await db.select().from(settings).where(eq(settings.key, CHANNEL_PAUSE_KEYS.sms))
    expect((pause?.value as { v: number }).v).toBeGreaterThan(ctx.now())
    const rows = [await rowOf(a.id, ka, 'sms'), await rowOf(b.id, kb, 'sms')]
    expect(rows.every((r) => r?.status === 'pending')).toBe(true)
    // The email of the same message went anyway
    expect(await rowOf(a.id, ka, 'email')).toMatchObject({ status: 'sent' })
    // While paused, nothing is sent by text
    const before = sms.sent.length
    await pass()
    expect(sms.sent.length).toBe(before)
    clock.advance(10)
    await pass()
    expect((await rowOf(b.id, kb, 'sms'))?.status).toBe('sent')
  })

  it('marketing email carries the unsubscribe link; an opted-out player and one who unsubscribed are skipped', async () => {
    const before = await getAllSettings(db)
    await putSetting(db, 'messaging.email_kinds', [...new Set([...DEFAULT_EMAIL_KINDS, 'comeback' as const])], null)
    try {
      const keen = await player({ email: true, contactEmail: true })
      const optedOut = await player({ email: true, contactEmail: true, optedOut: true })
      const unsubscribed = await player({ email: true, contactEmail: true })
      const [k1, k2, k3] = [key(), key(), key()]
      await enqueue(db, { userId: keen.id, kind: 'comeback', title: 'We miss you', text: 'Come back for 1 Raff.', dedupeKey: k1 })
      await enqueue(db, { userId: optedOut.id, kind: 'comeback', text: 'Come back.', dedupeKey: k2 })
      await enqueue(db, { userId: unsubscribed.id, kind: 'comeback', text: 'Come back.', dedupeKey: k3 })
      // Unsubscribed after it was queued
      await db.update(users).set({ contactEmail: false }).where(eq(users.id, unsubscribed.id))
      // Comeback offers wait out quiet hours: make sure it is not quiet now
      await putSetting(db, 'engagement.quiet_start_hour', 0, null)
      await putSetting(db, 'engagement.quiet_end_hour', 0, null)
      await pass()
      const mail = email.last(keen.email!)
      const link = /Stop these emails: (\S+)/.exec(mail?.text ?? '')?.[1]
      expect(link).toBeTruthy()
      expect(unsubscribeUserId(ctx.config, new URL(link!).searchParams.get('u')!)).toBe(keen.id)
      expect(await rowOf(optedOut.id, k2, 'email')).toMatchObject({ status: 'skipped', error: 'opted out' })
      expect(await rowOf(unsubscribed.id, k3, 'email')).toMatchObject({ status: 'skipped', error: 'unsubscribed' })
    } finally {
      await putSetting(db, 'messaging.email_kinds', [...DEFAULT_EMAIL_KINDS], null)
      await putSetting(db, 'engagement.quiet_start_hour', before['engagement.quiet_start_hour'] as number, null)
      await putSetting(db, 'engagement.quiet_end_hour', before['engagement.quiet_end_hour'] as number, null)
    }
  })

  it('without a sender for the channel: skipped as not configured, not retried', async () => {
    // This file's clock (other tests moved it), with no text-message sender
    const noSms = { ...ctx, channels: { ...ctx.channels, sms: undefined } }
    const p = await player({ phone: true })
    const k = key()
    await enqueue(db, { userId: p.id, kind: 'raffle_won', text: 'won', dedupeKey: k })
    await sendOutboundOnce(noSms, { gapMs: 0 })
    expect(await rowOf(p.id, k, 'sms')).toMatchObject({ status: 'skipped', error: 'not configured' })
  })
})

/* Broadcasts (spec 3.5, 8.3.1, 8.3.3) ------------------------------------------------------------- */

describe('broadcasts on several channels', () => {
  it('the preview counts each ticked channel and the SMS cost; the send fans out one row per channel', async () => {
    const boss = await admin()
    const legacy = await player({ telegram: true, phone: true })
    const claimed = await player({ telegram: true, password: true, email: true, contactEmail: true })
    const web = await player({ phone: true, email: true })
    const blocked = await player({ telegram: true, blocked: true })
    const ids = [legacy.id, claimed.id, web.id, blocked.id]
    const body = {
      title: 'Big news',
      text: 'A new raffle opens tonight.',
      audience: { type: 'users', users: ids },
      channels: ['inapp', 'telegram', 'sms', 'email'],
      smsText: 'Raffle Win: a new raffle opens tonight.',
      emailSubject: 'A new raffle tonight',
    }
    const preview = await http.post('/admin/v1/broadcasts/preview').set(boss.auth).send(body)
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    const p = preview.body as BroadcastPreview
    // Telegram: every legacy player not blocked, claimed or not; email: contact_email on only (an announcement)
    expect(p.recipients).toEqual({ inapp: 4, telegram: 2, sms: 2, email: 1 })
    expect(p.sms).toEqual({ pages: 1, units: 2 })
    expect(p.warnings.join(' ')).toMatch(/2 units/)

    const sent = await http.post('/admin/v1/broadcasts').set(boss.auth).send(body)
    expect(sent.status, JSON.stringify(sent.body)).toBe(201)
    await fanOutOnce(ctx, 5000, 100)
    const rows = await db.select().from(notifications).where(eq(notifications.broadcastId, sent.body.id))
    const by = (userId: string) => rows.filter((r) => r.userId === userId).map((r) => r.channel).sort()
    expect(by(legacy.id)).toEqual(['inapp', 'sms', 'telegram'])
    expect(by(claimed.id)).toEqual(['email', 'inapp', 'telegram'])
    expect(by(web.id)).toEqual(['inapp', 'sms'])
    expect(by(blocked.id)).toEqual(['inapp'])
    // The text message is the one written for SMS; the email has its own subject
    expect(rows.find((r) => r.channel === 'sms')?.text).toBe('Raffle Win: a new raffle opens tonight.')
    expect(rows.find((r) => r.channel === 'email')?.title).toBe('A new raffle tonight')
    await pass()
    expect(sms.last(legacy.phone!)?.text).toContain('Raffle Win: a new raffle opens tonight.')
    // An announcement email is marketing-like: it carries the unsubscribe link
    expect(email.last(claimed.email!)?.html).toContain('Stop these emails')

    const listed = await http.get('/admin/v1/broadcasts').set(boss.auth)
    const mine = (listed.body as { id: string; byChannel?: Record<string, { total: number }> }[]).find((b) => b.id === sent.body.id)
    expect(mine?.byChannel).toMatchObject({ inapp: { total: 4 }, telegram: { total: 2 }, sms: { total: 2 }, email: { total: 1 } })
    // The outbox list filters by channel
    const smsOnly = await http.get(`/admin/v1/notifications?channel=sms`).set(boss.auth)
    expect(smsOnly.status).toBe(200)
  })

  it('a claim link is only for Telegram, to people who have not claimed, and is checked', async () => {
    const boss = await admin()
    const bad = await http
      .post('/admin/v1/broadcasts')
      .set(boss.auth)
      .send({ text: 'Set up your account', audience: { type: 'all' }, channels: ['telegram', 'sms'], smsText: 'x', claimLink: true })
    expect(bad.status).toBe(400)
    const wrongAudience = await http.post('/admin/v1/broadcasts').set(boss.auth).send({ text: 'Set up your account', audience: { type: 'all' }, channels: ['telegram'], claimLink: true })
    expect(wrongAudience.status).toBe(400)
  })

  it('the placeholder is refused outside an account-link broadcast, and a row that holds it anyway mints nothing', async () => {
    const boss = await admin()
    const typed = await http
      .post('/admin/v1/broadcasts')
      .set(boss.auth)
      .send({ text: `Our new web app: ${CLAIM_LINK_PLACEHOLDER}`, audience: { type: 'all' }, channels: ['telegram'] })
    expect(typed.status).toBe(400)
    expect(typed.body.error.message).toContain(`${CLAIM_LINK_PLACEHOLDER} works only in an account-link message`)
    expect(typed.body.error.fields).toMatchObject({ text: expect.any(String) })
    const preview = await http
      .post('/admin/v1/broadcasts/preview')
      .set(boss.auth)
      .send({ text: 'News', audience: { type: 'all' }, channels: ['sms'], smsText: `Go to ${CLAIM_LINK_PLACEHOLDER}` })
    expect(preview.status).toBe(400)

    // Text from elsewhere (a raffle title, a system broadcast) can still hold it: sent as written, to everyone
    const claimed = await player({ telegram: true, password: true })
    const unclaimed = await player({ telegram: true })
    const b = await createBroadcast(db, {
      kind: 'announcement',
      title: 'News',
      text: `A raffle called ${CLAIM_LINK_PLACEHOLDER}`,
      openButton: false,
      audience: { type: 'users', userIds: [claimed.id, unclaimed.id] },
      channels: ['telegram'],
    })
    await fanOutOnce(ctx, 5000, 100)
    const sent = new Map<number, string>()
    ctx.sendTelegram = async (chatId, text) => {
      sent.set(chatId, text)
      return { messageId: 1 }
    }
    try {
      await sendPendingOnce(ctx, { max: 500, gapMs: 0 })
    } finally {
      ctx.sendTelegram = undefined
    }
    const rows = await db.select().from(notifications).where(and(eq(notifications.broadcastId, b.id), eq(notifications.channel, 'telegram')))
    expect(rows.map((r) => r.status)).toEqual(['sent', 'sent'])
    expect(sent.get(claimed.telegramId!)).toContain(`A raffle called ${CLAIM_LINK_PLACEHOLDER}`)
    expect(sent.get(unclaimed.telegramId!)).not.toContain('/claim#t=')
    expect(await liveClaimLinks(db, unclaimed.id, ctx.now())).toBe(0)
  })

  it('the claim placeholder is never stored with a real link; each send, retries included, mints a fresh one', async () => {
    const boss = await admin()
    const unclaimed = await player({ telegram: true })
    const claimsLater = await player({ telegram: true })
    const res = await http
      .post('/admin/v1/broadcasts')
      .set(boss.auth)
      .send({ title: 'We moved', text: 'Raffle Win is on the web now.', audience: { type: 'telegram_unclaimed' }, channels: ['telegram'], claimLink: true })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    await fanOutOnce(ctx, 5000, 100)
    const [row] = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.broadcastId, res.body.id), eq(notifications.userId, unclaimed.id)))
    expect(row?.text).toContain(CLAIM_LINK_PLACEHOLDER)
    expect(row?.text).not.toContain('/claim#t=')

    // The other one sets a password before the message goes: it is skipped, no link minted
    await db.update(users).set({ passwordHash: await hashPlayerPassword('a-long-passphrase'), passwordSetAt: new Date() }).where(eq(users.id, claimsLater.id))

    const sent: { chatId: number; text: string; button?: string }[] = []
    let fail = true
    ctx.sendTelegram = async (chatId, text, opts) => {
      if (chatId === unclaimed.telegramId) {
        sent.push({ chatId, text, button: opts?.buttons?.[0]?.[0]?.url })
        if (fail) throw { error_code: 500, description: 'Internal Server Error' }
      }
      return { messageId: 1 }
    }
    await sendPendingOnce(ctx, { max: 500, gapMs: 0 })
    const [later] = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.broadcastId, res.body.id), eq(notifications.userId, claimsLater.id)))
    expect(later).toMatchObject({ status: 'skipped', error: 'already claimed' })
    expect(await liveClaimLinks(db, claimsLater.id, ctx.now())).toBe(0)

    fail = false
    clock.advance(120)
    await sendPendingOnce(ctx, { max: 500, gapMs: 0 })
    expect(sent).toHaveLength(2)
    const links = sent.map((s) => /href="([^"]+)"/.exec(s.text)?.[1])
    expect(links[0]).toMatch(/^https:\/\/raffwintest\.example\/claim#t=/)
    expect(links[1]).toMatch(/^https:\/\/raffwintest\.example\/claim#t=/)
    expect(links[0]).not.toBe(links[1])
    // Each send also carries its link as a plain URL button (not a Mini App button)
    expect(sent.map((s) => s.button)).toEqual(links)
    // The first link was voided by the retry: one live link, and only hashes are stored
    const tokens = await db.select().from(accountClaimTokens).where(eq(accountClaimTokens.userId, unclaimed.id))
    expect(tokens).toHaveLength(2)
    expect(tokens.filter((t) => t.voidedAt === null)).toHaveLength(1)
    expect(tokens.every((t) => t.notificationId === row!.id && t.source === 'broadcast')).toBe(true)
    const raw = links[1]!.split('#t=')[1]!
    expect(JSON.stringify(tokens)).not.toContain(raw)
    const [after] = await db.select().from(notifications).where(eq(notifications.id, row!.id))
    expect(after).toMatchObject({ status: 'sent' })
    expect(after?.text).toContain(CLAIM_LINK_PLACEHOLDER)
    expect(after?.text).not.toContain(raw)
    ctx.sendTelegram = undefined
    clock.advance(-120)
  })

  it('a test goes only to the admin, on each ticked channel, and is recorded as a test', async () => {
    const boss = await admin('super_admin', { email: `boss.${randomBytes(4).toString('hex')}@example.com` })
    const calls: { chatId: number; text: string }[] = []
    ctx.sendTelegram = async (chatId, text) => {
      calls.push({ chatId, text })
      return { messageId: 7 }
    }
    const phone = nigerianPhone()
    const res = await http
      .post('/admin/v1/broadcasts')
      .set(boss.auth)
      .send({ title: 'Preview', text: 'How does this look?', audience: { type: 'all' }, channels: ['telegram', 'sms', 'email'], smsText: 'How does this look?', emailSubject: 'Preview', test: true, testPhone: phone })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body).toMatchObject({ status: 'done', total: 3, sent: 3 })
    expect(calls.map((c) => c.chatId)).toEqual([boss.tg])
    // The SMS as written, with the open button as a link
    expect(sms.last(phone)?.text).toBe('How does this look?\nhttps://raffwintest.example/')
    expect(email.last(boss.row.email!)?.subject).toBe('Preview')
    const recorded = await db.select().from(outboundMessages).where(and(eq(outboundMessages.adminId, boss.row.id), eq(outboundMessages.purpose, 'test')))
    expect(recorded.map((r) => r.channel).sort()).toEqual(['email', 'sms'])
    ctx.sendTelegram = undefined
  })

  it('paid test messages are capped per admin per hour, and the audit row names where each went, masked', async () => {
    const boss = await admin('super_admin')
    const test = (testPhone: string) =>
      http.post('/admin/v1/broadcasts').set(boss.auth).send({ text: 'Test', audience: { type: 'all' }, channels: ['sms'], smsText: 'Test', test: true, testPhone })
    const phones = Array.from({ length: TEST_SENDS_PER_HOUR + 1 }, () => nigerianPhone())
    for (const p of phones.slice(0, TEST_SENDS_PER_HOUR)) expect((await test(p)).status).toBe(201)
    const over = await test(phones[TEST_SENDS_PER_HOUR]!)
    expect(over.status).toBe(429)
    expect(over.body.error).toMatchObject({ code: 'RATE_LIMITED' })
    expect(sms.last(phones[TEST_SENDS_PER_HOUR]!)).toBeNull()

    const [row] = await db.select().from(auditLog).where(and(eq(auditLog.action, 'broadcast.test'), eq(auditLog.adminId, boss.row.id))).orderBy(desc(auditLog.seq)).limit(1)
    const to = (row!.after as { to: { phone: string; email: string | null; typedIn: boolean } }).to
    expect(to).toEqual({ phone: maskPhone(phones[TEST_SENDS_PER_HOUR - 1]!), email: null, typedIn: true })
    expect(JSON.stringify(row!.after)).not.toContain(phones[TEST_SENDS_PER_HOUR - 1]!)
  })
})

/* Integrations (spec 3.2, 8.2.3, 8.3.4) ----------------------------------------------------------- */

describe('/admin/v1/integrations', () => {
  it('never returns a secret, saves and tests each provider, and is for integrations.manage only', async () => {
    const boss = await admin()
    const viewer = await admin('viewer')
    expect((await http.get('/admin/v1/integrations').set(viewer.auth)).status).toBe(403)

    const apiKey = `TL${randomBytes(16).toString('hex')}`
    const token = `zepto${randomBytes(16).toString('hex')}`
    const secretKey = `sk_test_${randomBytes(16).toString('hex')}`
    const puts = [
      await http.put('/admin/v1/integrations/termii').set(boss.auth).send({ secrets: { apiKey }, enabled: true }),
      await http.put('/admin/v1/integrations/zeptomail').set(boss.auth).send({ secrets: { token }, config: { fromAddress: 'noreply@raffwin.example' }, enabled: true }),
      await http.put('/admin/v1/integrations/paystack').set(boss.auth).send({ secrets: { secretKey }, enabled: true }),
    ]
    for (const r of puts) {
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      for (const s of [apiKey, token, secretKey]) expect(JSON.stringify(r.body)).not.toContain(s)
    }
    const list = await http.get('/admin/v1/integrations').set(boss.auth)
    expect(list.status).toBe(200)
    expect(list.headers['cache-control']).toBe('no-store')
    for (const s of [apiKey, token, secretKey]) expect(JSON.stringify(list.body)).not.toContain(s)
    expect(JSON.stringify(list.body)).toContain(apiKey.slice(-4))

    // Termii and ZeptoMail: a real test message through the channel (the fakes here), recorded
    const phone = nigerianPhone()
    const t1 = await http.post('/admin/v1/integrations/termii/test').set(boss.auth).send({ to: phone })
    expect(t1.body).toMatchObject({ ok: true })
    expect(sms.last(phone)?.purpose).toBe('test')
    expect((await http.post('/admin/v1/integrations/termii/test').set(boss.auth).send({})).status).toBe(400)
    const t2 = await http.post('/admin/v1/integrations/zeptomail/test').set(boss.auth).send({ to: 'ops@example.com' })
    expect(t2.body).toMatchObject({ ok: true })
    expect(email.last('ops@example.com')?.subject).toBe('Raffle Win: test email')
    email.failNext('rejected', 'ZeptoMail refused the Send Mail token (401): Invalid API Token found')
    const t3 = await http.post('/admin/v1/integrations/zeptomail/test').set(boss.auth).send({ to: 'ops@example.com' })
    expect(t3.body).toEqual({ ok: false, message: 'ZeptoMail refused the Send Mail token (401): Invalid API Token found' })

    // Paystack: the balance, from the local stub, with the key in the header only
    stubSeen.length = 0
    const t4 = await http.post('/admin/v1/integrations/paystack/test').set(boss.auth).send({})
    expect(t4.body).toMatchObject({ ok: true, message: expect.stringContaining('NGN 1,234.56') })
    expect(stubSeen).toEqual([{ path: '/balance', authorization: `Bearer ${secretKey}` }])
    expect(JSON.stringify(t4.body)).not.toContain(secretKey)

    expect((await http.post('/admin/v1/integrations/nope/test').set(boss.auth).send({})).status).toBe(404)
    // The last test is shown on the list
    const after = (await http.get('/admin/v1/integrations').set(boss.auth)).body as { items: { key: string; lastTest?: unknown }[] }
    expect(JSON.stringify(after.items.find((i) => i.key === 'paystack'))).toContain('NGN 1,234.56')
  })

  it('refuses a Paystack key of the wrong mode for the server (spec 8.2.3)', async () => {
    const staging = testApp({ NODE_ENV: 'staging', PUBLIC_APP_URL: APP_URL }, { schema })
    const [a] = await db
      .insert(adminUsers)
      .values({ name: 'Keys admin', username: `keys_${randomBytes(4).toString('hex')}`, role: 'super_admin' })
      .returning({ id: adminUsers.id })
    const live = `sk_live_${randomBytes(16).toString('hex')}`
    await expect(saveIntegration(staging.ctx, a!.id, 'paystack', { secrets: { secretKey: live }, enabled: true }, meta)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('test key'),
    })
    const production = testApp({ NODE_ENV: 'production', PUBLIC_APP_URL: APP_URL }, { schema })
    await expect(
      saveIntegration(production.ctx, a!.id, 'paystack', { secrets: { secretKey: `sk_test_${randomBytes(16).toString('hex')}` }, enabled: true }, meta),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})

/* Admin alerts (spec 3.7, 8.3.6) ----------------------------------------------------------------- */

describe('admin alert delivery', () => {
  it('queues one message per receiving admin (email when verified, else Telegram) and sends it on the next pass', async () => {
    const withEmail = await admin('super_admin', { email: `alerts.${randomBytes(4).toString('hex')}@example.com` })
    const viaTelegram = await admin('super_admin')
    const calls: { chatId: number; text: string }[] = []
    ctx.sendTelegram = async (chatId, text) => {
      calls.push({ chatId, text })
      return { messageId: 9 }
    }
    const alert = await raiseAdminAlert(db, { kind: 'provider_failing', severity: 'high', title: 'Text messages are failing', body: 'Termii failed 5 times in a row.', dedupeKey: `t:${randomUUID()}` })
    const first = await pass()
    expect(first.alerts).toBeGreaterThanOrEqual(1)
    const rows = await db.select().from(outboundMessages).where(eq(outboundMessages.alertId, alert.id))
    const forEmail = rows.find((r) => r.adminId === withEmail.row.id)
    const forTelegram = rows.find((r) => r.adminId === viaTelegram.row.id)
    expect(forEmail).toMatchObject({ channel: 'email', purpose: 'admin_alert', status: 'sent' })
    expect(forTelegram).toMatchObject({ channel: 'telegram', destination: String(viaTelegram.tg), status: 'sent' })
    expect(email.last(withEmail.row.email!)?.subject).toBe('Raffle Win admin: Text messages are failing')
    expect(calls.some((c) => c.chatId === viaTelegram.tg && c.text.startsWith('Text messages are failing'))).toBe(true)
    // Queued once
    const second = await pass()
    expect(second.alertMessages).toBe(0)
    ctx.sendTelegram = undefined
  })
})

/* The moved bot (spec 3.6) ---------------------------------------------------------------------- */

const BOT_USER = {
  id: 1,
  is_bot: true as const,
  first_name: 'Raffle Win',
  username: 'raffwin_test_bot',
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
}

function botHarness() {
  const calls: { method: string; payload: Record<string, unknown> }[] = []
  const transformer: Transformer = async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> })
    const result = method === 'sendMessage' ? { message_id: calls.length, date: 0, chat: { id: (payload as { chat_id: number }).chat_id, type: 'private' }, text: '' } : true
    return { ok: true, result } as never
  }
  const bot = createBot({ token: BOT_TOKEN, appUrl: APP_URL, envLabel: 'test', log: pino({ level: 'silent' }), app: ctx, testing: { botInfo: BOT_USER, transformer } })
  let id = 1
  const send = (tg: number, text: string) =>
    bot.handleUpdate({
      update_id: (id += 1),
      message: {
        message_id: (id += 1),
        date: Math.floor(Date.now() / 1000),
        chat: { id: tg, type: 'private', first_name: 'Ada' },
        from: { id: tg, is_bot: false, first_name: 'Ada' },
        text,
        ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }] } : {}),
      },
    } as never)
  const last = () => {
    const p = calls.filter((c) => c.method === 'sendMessage').at(-1)?.payload
    const button = (p?.reply_markup as { inline_keyboard: { text: string; url: string }[][] } | undefined)?.inline_keyboard[0]?.[0]
    return { text: String(p?.text ?? ''), button }
  }
  return { send, last, calls }
}

describe('the moved bot', () => {
  it('an account without a password gets its own claim link; a newer reply voids the older', async () => {
    const h = botHarness()
    const p = await player({ telegram: true })
    await h.send(p.telegramId!, '/start')
    const first = h.last()
    expect(first.text).toContain(MOVE_HEADLINE)
    expect(first.text).toContain('Test environment')
    expect(first.button?.text).toBe('Set up my account')
    expect(first.button?.url).toMatch(/^https:\/\/raffwintest\.example\/claim#t=[A-Za-z0-9_-]+$/)
    expect(await liveClaimLinks(db, p.id, ctx.now())).toBe(1)

    // Anything else written to the bot gets the same answer, with a fresh link
    await h.send(p.telegramId!, 'hello?')
    const second = h.last()
    expect(second.button?.url).not.toBe(first.button?.url)
    expect(await liveClaimLinks(db, p.id, ctx.now())).toBe(1)
    const tokens = await db.select().from(accountClaimTokens).where(eq(accountClaimTokens.userId, p.id))
    expect(tokens.map((t) => t.source)).toEqual(['bot', 'bot'])
  })

  it('a claimed account is sent to sign in; a stranger to sign up, with the referral code from the link', async () => {
    const h = botHarness()
    const claimed = await player({ telegram: true, password: true })
    await h.send(claimed.telegramId!, '/start')
    expect(h.last().button).toEqual({ text: 'Sign in', url: 'https://raffwintest.example/signin' })
    expect(await liveClaimLinks(db, claimed.id, ctx.now())).toBe(0)

    const code = newReferralCode()
    await h.send(telegramId(), `/start ref_${code}`)
    expect(h.last().button).toEqual({ text: 'Create my account', url: `https://raffwintest.example/r/${code}` })
    await h.send(telegramId(), '/help')
    expect(h.last().button).toEqual({ text: 'Create my account', url: 'https://raffwintest.example/signup' })
    // Nothing but sendMessage: no keyboards asking for a phone, no Mini App buttons
    expect(JSON.stringify(h.calls)).not.toContain('web_app')
    expect(JSON.stringify(h.calls)).not.toContain('request_contact')
  })

  it('the claim link address is the app’s /claim page with the token in the fragment', () => {
    expect(claimLinkUrl(APP_URL, 'abc')).toBe('https://raffwintest.example/claim#t=abc')
  })

  // Moved here from the retired bot admin sign-in tests: the prompt itself is kept for the admin pages
  it('the sign-in prompt says LIVE on production and TEST everywhere else', () => {
    expect(masterPrompt({ NODE_ENV: 'production', BOT_USERNAME: 'raffwin_bot' })).toMatch(/^LIVE admin sign-in \(@raffwin_bot.*Send the LIVE master password/)
    expect(masterPrompt({ NODE_ENV: 'staging', BOT_USERNAME: 'raffwin_test_bot' })).toMatch(/^TEST admin sign-in \(@raffwin_test_bot.*Send the TEST master password/)
  })
})
