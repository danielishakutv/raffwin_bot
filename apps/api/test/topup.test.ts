/**
 * Buying Raffs inside the app (spec 2 and 8.2), against a local Paystack stub:
 * starting an order, the status poll, the webhook, the reconcile loop, and
 * every case where money arrives but must not be credited by itself.
 */
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { adminAlerts, ledger, notifications, paymentEvents, paymentOrders, purchases, securityEvents, users, type PaymentOrderRow } from '../src/db/schema'
import { paystackTestHooks } from '../src/providers/paystack'
import { saveIntegration } from '../src/services/integrations'
import { putSetting } from '../src/services/settings'
import { ABANDON_ANYWAY_AFTER_MS, reconcileOnce } from '../src/services/topup/loop'
import { createOrder } from '../src/services/topup/orders'
import { settle } from '../src/services/topup/settle'
import type { AppContext } from '../src/context'
import { member, webMember, type Member, type WebMember } from './fixtures'
import { isolatedSchema, testApp } from './helpers'
import { APP_URL, topupHarness } from './topup-harness'

const h = await topupHarness('topup')
const { http, db, ctx, clock, stub } = h

const balanceOf = async (userId: string) => (await db.select({ b: users.balanceCache }).from(users).where(eq(users.id, userId)))[0]!.b
const purchaseLedger = (userId: string) => db.select().from(ledger).where(and(eq(ledger.userId, userId), eq(ledger.type, 'purchase')))
const alertsFor = async (kind: string, orderId: string) =>
  (await db.select().from(adminAlerts).where(eq(adminAlerts.kind, kind))).filter((a) => (a.data as { orderId?: string }).orderId === orderId)
/** The base and bonus an amount buys at a price, as the spec says (8.2.5) */
const raffsAt = (naira: number, price: number, pct = 0) => {
  const base = Math.floor((naira * 100) / price)
  return { base, bonus: Math.floor((base * pct) / 100) }
}

describe('options', () => {
  it('gives this hour\'s price, the packages, the limits and the ways to pay', async () => {
    const m = await webMember(h, { email: true })
    const o = await h.options(m)
    expect(o).toMatchObject({ enabled: true, needsEmail: false, minNaira: 500, maxNaira: 500_000, methods: ['transfer', 'card', 'other'] })
    expect(o.rate).toMatchObject({ id: expect.any(String), nairaPerRaffKobo: expect.any(Number), validUntil: expect.any(String) })
    expect(o.packages).toHaveLength(4)
    expect((await http.get('/v1/topup/options')).status).toBe(401)
  })

  it('is switched off, and refuses to start, while Paystack is not set up', async () => {
    const bare = testApp({ PUBLIC_APP_URL: APP_URL }, { schema: await isolatedSchema('topup_off') })
    const m = await webMember(bare)
    const o = await m.get('/v1/topup/options')
    expect(o.body.enabled).toBe(false)
    const res = await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: randomUUID(), rateId: o.body.rate.id })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('NOT_READY')
    expect(stub.calls.filter((c) => c.path === '/transaction/initialize')).toHaveLength(0)
  })
})

describe('the email Paystack is given: the player\'s own, confirmed once', () => {
  const initializeCalls = () => stub.calls.filter((c) => c.path === '/transaction/initialize').length
  const EMAIL_REQUIRED = { code: 'EMAIL_REQUIRED', message: 'Confirm your email first. Paystack sends your receipt there.' }
  const userRow = async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0]!
  /** The contact change as Settings does it: the password, then the code sent to the address (devCode here: no email provider in tests) */
  const startContact = async (m: WebMember, address: string) => {
    const s = await m.post('/v1/account/contact/start', { identifier: address, password: m.password })
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.body.devCode).toMatch(/^\d{6}$/)
    return s.body as { challengeId: string; devCode: string }
  }

  it('the options say whether this player still has to confirm an email', async () => {
    const phoneOnly = await webMember(h)
    expect((await h.options(phoneOnly)).needsEmail).toBe(true)
    const withEmail = await webMember(h, { email: true })
    expect((await h.options(withEmail)).needsEmail).toBe(false)
    // An address typed before emails were verified is not a confirmed one
    const typedOnce = await webMember(h)
    await db.update(users).set({ emailUnverified: `typed.${randomUUID().slice(0, 8)}@example.com` }).where(eq(users.id, typedOnce.userId))
    expect((await h.options(typedOnce)).needsEmail).toBe(true)
  })

  it('a player with no confirmed email is refused with EMAIL_REQUIRED before Paystack is called or any order is written', async () => {
    const m = await webMember(h)
    await db.update(users).set({ emailUnverified: `typed.${randomUUID().slice(0, 8)}@example.com` }).where(eq(users.id, m.userId))
    const { rate } = await h.options(m)
    const before = initializeCalls()
    const res = await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: randomUUID(), rateId: rate.id })
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body.error).toMatchObject(EMAIL_REQUIRED)
    expect(initializeCalls()).toBe(before)
    expect(await h.ordersOf(m.userId)).toHaveLength(0)
  })

  it('once the email is confirmed through the account contact routes, the top-up starts and Paystack gets exactly that email', async () => {
    const m = await webMember(h)
    const address = `payer.${randomUUID().slice(0, 8)}@example.com`
    const s = await startContact(m, address)

    // A code sent but not yet typed back is not a confirmed email
    const { rate } = await h.options(m)
    expect((await h.options(m)).needsEmail).toBe(true)
    const early = await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: randomUUID(), rateId: rate.id })
    expect(early.body.error).toMatchObject(EMAIL_REQUIRED)
    expect(await h.ordersOf(m.userId)).toHaveLength(0)

    const v = await m.post('/v1/account/contact/verify', { challengeId: s.challengeId, code: s.devCode })
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    expect(v.body).toMatchObject({ email: address, emailVerified: true })
    expect((await h.options(m)).needsEmail).toBe(false)

    const t = await h.start(m, 1000, 'card')
    expect(stub.initialized.get(t.reference)!.email).toBe(address)
    expect(t.order.paystackEmail).toBe(address)
  })

  it('checks again under the player\'s row lock: an email gone since the request began cannot slip through', async () => {
    const m = await webMember(h)
    // The row as it was read when the request began: it still had a confirmed email
    const stale = { ...(await userRow(m.userId)), email: `gone.${randomUUID().slice(0, 8)}@example.com`, emailVerifiedAt: new Date(ctx.now()) }
    const { rate } = await h.options(m)
    const before = initializeCalls()
    const meta = { ipHash: null, userAgent: 'vitest', requestId: randomUUID(), route: 'POST /v1/topup' }
    await expect(createOrder(ctx, stale, { naira: 1000, method: 'card', idempotencyKey: randomUUID(), rateId: rate.id }, meta)).rejects.toMatchObject(EMAIL_REQUIRED)
    expect(initializeCalls()).toBe(before)
    expect(await h.ordersOf(m.userId)).toHaveLength(0)
  })

  it('an order started before this rule, with a made-up address stored, still settles', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    const placeholder = `u${m.userId.replace(/-/g, '')}@pay.app.raffwin.test`
    await db.update(paymentOrders).set({ paystackEmail: placeholder }).where(eq(paymentOrders.id, t.order.id))
    await db.update(users).set({ email: null, emailVerifiedAt: null }).where(eq(users.id, m.userId))
    stub.pay(t.reference)
    clock.advance(6)
    const done = await m.get(`/v1/topup/${t.reference}`)
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ status: 'paid', balance: t.raffs })
    expect(await h.orderOf(t.reference)).toMatchObject({ status: 'paid', paystackEmail: placeholder })
  })
})

describe('a top-up with no webhook at all', () => {
  it('the status poll alone credits an account with no Telegram id: one ledger row, the purchases row as the order fixed it', async () => {
    const m = await webMember(h, { email: true })
    const { rate } = await h.options(m)
    const t = await h.start(m, 5000, 'card')
    const want = raffsAt(5000, rate.nairaPerRaffKobo, 5)
    expect(t).toMatchObject({ naira: 5000, raffs: want.base + want.bonus, bonusRaffs: want.bonus, authorizationUrl: expect.stringMatching(/^https:\/\/checkout\.paystack\.test\//) })
    // Every new order is RAFF- and 32 upper-case hex, and exactly that is stored and sent to Paystack
    expect(t.reference).toMatch(/^RAFF-[0-9A-F]{32}$/)
    expect(t.order.reference).toBe(t.reference)
    expect(Date.parse(t.payBy) - Date.parse(t.order.createdAt.toISOString())).toBe(2 * 3_600_000)

    // What Paystack was asked: the exact kobo, NGN, the verified email, the done page, the card channel, our ids
    const init = stub.initialized.get(t.reference)!
    expect(init.reference).toBe(t.reference)
    expect(init).toMatchObject({ amount: 500_000, currency: 'NGN', email: m.email, callback_url: `${APP_URL}wallet/topup/done`, channels: ['card'], metadata: { userId: m.userId, orderId: t.order.id } })

    const waiting = await m.get(`/v1/topup/${t.reference}`)
    expect(waiting.body).toMatchObject({ status: 'pending', balance: null, creditedAt: null, message: 'We are confirming your payment.' })

    const paid = stub.pay(t.reference, { paid_at: new Date(ctx.now() + 60_000).toISOString(), channel: 'card', fees: 8_500 })
    clock.advance(6)
    const done = await m.get(`/v1/topup/${t.reference}`)
    expect(done.body).toMatchObject({ status: 'paid', raffs: want.base + want.bonus, bonusRaffs: want.bonus, balance: want.base + want.bonus, message: 'Your Raffs are in your balance.' })
    expect(await balanceOf(m.userId)).toBe(want.base + want.bonus)

    const [p] = await db.select().from(purchases).where(eq(purchases.reference, t.reference))
    expect(p).toMatchObject({
      userId: m.userId,
      telegramId: null,
      quoteId: t.order.id,
      origin: 'in_app',
      source: 'paystack',
      rateId: rate.id,
      nairaKobo: 500_000,
      nairaPerRaffKobo: rate.nairaPerRaffKobo,
      baseRaffs: want.base,
      bonusRaffs: want.bonus,
      raffs: want.base + want.bonus,
    })
    expect(p!.paidAt.toISOString()).toBe(paid.paid_at)
    const rows = await purchaseLedger(m.userId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ raffs: want.base + want.bonus, referenceType: 'purchase', referenceId: p!.id, note: `Bought for ₦5,000 (${want.bonus} bonus)`, id: p!.ledgerId })
    expect(await db.select().from(ledger).where(and(eq(ledger.userId, m.userId), eq(ledger.type, 'bonus')))).toHaveLength(0)

    const order = await h.orderOf(t.reference)
    expect(order).toMatchObject({ status: 'paid', purchaseId: p!.id, creditedRaffs: want.base + want.bonus, settledVia: 'status', feesKobo: 8_500, paidKobo: 500_000, paidCurrency: 'NGN', paystackChannel: 'card' })
  })

  it('Paystack gets the player\'s own verified email, never a made-up one', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000, 'other')
    const init = stub.initialized.get(t.reference)!
    expect(init.email).toBe(m.email)
    expect(t.order.paystackEmail).toBe(m.email)
    expect(init.email).not.toContain('@pay.')
    // 'other' leaves the channels to Paystack
    expect(init.channels).toBeUndefined()
  })

  it('the reconcile loop credits an order nobody polls, after 60 s', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000, 'transfer')
    expect(stub.initialized.get(t.reference)!.channels).toEqual(['bank_transfer'])
    stub.pay(t.reference)
    // Too young for the loop
    await reconcileOnce(ctx)
    expect((await h.orderOf(t.reference)).status).toBe('pending')
    clock.advance(61)
    const o = await h.reconcileUntil(t.reference, (x) => x.status === 'paid')
    expect(o.settledVia).toBe('reconcile')
    expect(await balanceOf(m.userId)).toBe(t.raffs)
  })

  it('the status poll asks Paystack at most once every 5 s per order', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    await Promise.all([m.get(`/v1/topup/${t.reference}`), m.get(`/v1/topup/${t.reference}`), m.get(`/v1/topup/${t.reference}`)])
    expect(stub.verifyCount(t.reference)).toBe(1)
    await m.get(`/v1/topup/${t.reference}`)
    expect(stub.verifyCount(t.reference)).toBe(1)
    clock.advance(6)
    await m.get(`/v1/topup/${t.reference}`)
    expect(stub.verifyCount(t.reference)).toBe(2)
  })

  it('shows a player only their own orders', async () => {
    const a = await webMember(h, { email: true })
    const b = await webMember(h, { email: true })
    const t = await h.start(a, 1000)
    expect((await b.get(`/v1/topup/${t.reference}`)).status).toBe(404)
    expect((await a.get('/v1/topup/ps_not_ours')).status).toBe(404)
    expect((await a.get(`/v1/topup/RAFF-${'0'.repeat(32)}`)).status).toBe(404)
    expect((await a.get(`/v1/topup/rw_${'0'.repeat(32)}`)).status).toBe(404)
    // The same order in the other case is not a reference of ours
    expect((await a.get(`/v1/topup/${t.reference.toLowerCase()}`)).status).toBe(404)
  })
})

describe('the webhook', () => {
  it('alone credits a Telegram player, who is told by the bot; a redelivery is stored once and credits nothing more', async () => {
    const m = await member(http)
    await h.giveEmail(m.userId)
    const t = await h.start(m, 1000, 'transfer')
    stub.pay(t.reference)
    const data = { reference: t.reference, amount: 100_000, currency: 'NGN', status: 'success' }
    expect((await h.webhook('charge.success', data)).status).toBe(200)
    const o = await h.orderOf(t.reference)
    expect(o).toMatchObject({ status: 'paid', settledVia: 'webhook' })
    expect(await balanceOf(m.userId)).toBe(t.raffs)
    const [note] = await db.select().from(notifications).where(and(eq(notifications.userId, m.userId), eq(notifications.kind, 'purchase')))
    expect(note?.text).toContain(`${t.raffs.toLocaleString('en-NG')} Raffs are in your balance`)
    expect(note?.dedupeKey).toBe(`purchase:${o.purchaseId}`)

    expect((await h.webhook('charge.success', data)).status).toBe(200)
    expect(await db.select().from(paymentEvents).where(eq(paymentEvents.reference, t.reference))).toHaveLength(1)
    expect(await purchaseLedger(m.userId)).toHaveLength(1)
    expect(await balanceOf(m.userId)).toBe(t.raffs)
  })

  it('refuses a bad signature with 401 and a security event, storing nothing', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    stub.pay(t.reference)
    const res = await h.webhook('charge.success', { reference: t.reference }, { key: 'sk_live_wrongwrongwrong' })
    expect(res.status).toBe(401)
    const unsigned = await http.post('/paystack/webhook').set('content-type', 'application/json').send(JSON.stringify({ event: 'charge.success', data: { reference: t.reference } }))
    expect(unsigned.status).toBe(401)
    expect((await db.select().from(securityEvents).where(eq(securityEvents.kind, 'paystack_bad_signature'))).length).toBeGreaterThanOrEqual(2)
    expect(await db.select().from(paymentEvents).where(eq(paymentEvents.reference, t.reference))).toHaveLength(0)
    expect((await h.orderOf(t.reference)).status).toBe('pending')
  })

  it('answers 200 for another business\'s reference and stores it nowhere', async () => {
    const before = (await db.select().from(paymentEvents)).length
    const alertsBefore = (await db.select().from(adminAlerts)).length
    const hex = '0123456789ABCDEF'.repeat(2)
    const notOurs = [
      'T123456789',
      `OTHER-${hex}`,
      'OTHER-1766000000-ABC123',
      `WAL-${hex}`,
      `ip_${'a'.repeat(32)}`,
      `raff-${hex.toLowerCase()}`,
      `RAFF-${hex.slice(1)}`,
      `RAFF-${hex.toLowerCase()}`,
      `rw_${'A'.repeat(32)}`,
    ]
    const callsBefore = stub.calls.length
    for (const reference of notOurs) {
      expect((await h.webhook('charge.success', { reference })).status).toBe(200)
      expect((await h.webhook('refund.processed', { transaction_reference: reference })).status).toBe(200)
      expect((await h.webhook('charge.dispute.create', { transaction: { reference } })).status).toBe(200)
      expect(await db.select().from(paymentEvents).where(eq(paymentEvents.reference, reference))).toHaveLength(0)
    }
    expect((await db.select().from(paymentEvents)).length).toBe(before)
    expect((await db.select().from(adminAlerts)).length).toBe(alertsBefore)
    // Paystack is never even asked about them
    expect(stub.calls.length).toBe(callsBefore)
    expect(stub.calls.some((c) => c.path.includes('T123456789'))).toBe(false)
    // A signed body that is not JSON is acknowledged too
    expect((await h.webhook('', {}, { raw: 'not json' })).status).toBe(200)
  })

  it('a success under one of our references with no order raises unmatched_payment and credits nobody', async () => {
    const reference = `RAFF-${randomUUID().replace(/-/g, '').toUpperCase()}`
    stub.answer(reference, { amount: 250_000, metadata: {} })
    expect((await h.webhook('charge.success', { reference })).status).toBe(200)
    const [ev] = await db.select().from(paymentEvents).where(eq(paymentEvents.reference, reference))
    expect(ev).toMatchObject({ event: 'charge.success', orderId: null })
    const alerts = (await db.select().from(adminAlerts).where(eq(adminAlerts.kind, 'unmatched_payment'))).filter((a) => (a.data as { reference?: string }).reference === reference)
    expect(alerts).toHaveLength(1)
    expect(await db.select().from(purchases).where(eq(purchases.reference, reference))).toHaveLength(0)
  })

  it('refunds and disputes are noted on the order with one high alert per kind; no Raffs are taken back', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    stub.pay(t.reference)
    await h.webhook('charge.success', { reference: t.reference })
    expect(await balanceOf(m.userId)).toBe(t.raffs)

    await h.webhook('refund.pending', { transaction_reference: t.reference, amount: 100_000 })
    await h.webhook('refund.processed', { transaction_reference: t.reference, amount: 100_000 })
    await h.webhook('charge.dispute.create', { transaction: { reference: t.reference } })
    await h.webhook('charge.dispute.remind', { transaction: { reference: t.reference } })
    const o = await h.orderOf(t.reference)
    expect(o.refundedAt).not.toBeNull()
    expect(o.disputedAt).not.toBeNull()
    expect(o.status).toBe('paid')
    const refunded = await alertsFor('payment_refunded', o.id)
    const disputed = await alertsFor('payment_disputed', o.id)
    expect(refunded).toHaveLength(1)
    expect(disputed).toHaveLength(1)
    expect(refunded[0]!.severity).toBe('high')
    expect(await balanceOf(m.userId)).toBe(t.raffs)
    expect(await db.select().from(paymentEvents).where(eq(paymentEvents.reference, t.reference))).toHaveLength(5)
  })
})

describe('one payment, many messengers', () => {
  it('webhook, status poll, reconcile loop and direct settles at the same moment credit it once', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 2000)
    stub.pay(t.reference)
    clock.advance(61)
    const outcomes = await Promise.all([
      h.webhook('charge.success', { reference: t.reference }).then((r) => r.status),
      m.get(`/v1/topup/${t.reference}`).then((r) => r.body.status as string),
      reconcileOnce(ctx),
      settle(ctx, t.reference, 'reconcile'),
      settle(ctx, t.reference, 'webhook'),
      settle(ctx, t.reference, 'status'),
    ])
    expect(outcomes[0]).toBe(200)
    const settled = outcomes.slice(3) as string[]
    expect(settled.filter((s) => s === 'credited').length).toBeLessThanOrEqual(1)
    expect(await db.select().from(purchases).where(eq(purchases.reference, t.reference))).toHaveLength(1)
    expect(await purchaseLedger(m.userId)).toHaveLength(1)
    expect(await balanceOf(m.userId)).toBe(t.raffs)
    expect((await h.orderOf(t.reference)).status).toBe('paid')
  })
})

describe('money that arrives but is not credited by itself', () => {
  async function paidAndSettled(over: Parameters<typeof stub.pay>[1], prepare?: (t: Awaited<ReturnType<typeof h.start>>, userId: string) => Promise<void>) {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 3000)
    if (prepare) await prepare(t, m.userId)
    stub.pay(t.reference, over)
    expect((await h.webhook('charge.success', { reference: t.reference })).status).toBe(200)
    const o = await h.orderOf(t.reference)
    expect(o.status).toBe('flagged')
    expect(o.purchaseId).toBeNull()
    expect(await balanceOf(m.userId)).toBe(0)
    expect(await db.select().from(purchases).where(eq(purchases.reference, t.reference))).toHaveLength(0)
    expect(await alertsFor('payment_flagged', o.id)).toHaveLength(1)
    return { o, m, t }
  }

  it('a different amount', async () => {
    const { o } = await paidAndSettled({ amount: 300_100 })
    expect(o).toMatchObject({ flagReason: 'amount_mismatch', paidKobo: 300_100 })
    const ev = await db.select().from(securityEvents).where(eq(securityEvents.kind, 'payment_mismatch'))
    expect(ev.some((e) => (e.details as { orderId?: string }).orderId === o.id)).toBe(true)
  })

  it('another currency', async () => {
    const { o } = await paidAndSettled({ currency: 'USD' })
    expect(o).toMatchObject({ flagReason: 'amount_mismatch', paidCurrency: 'USD' })
  })

  it('verify naming another reference, or another order or player in its metadata', async () => {
    const wrongRef = await paidAndSettled({ reference: `RAFF-${'B'.repeat(32)}` })
    expect(wrongRef.o.flagReason).toBe('details_mismatch')
    const wrongMeta = await paidAndSettled({ metadata: { userId: randomUUID(), orderId: randomUUID() } })
    expect(wrongMeta.o.flagReason).toBe('details_mismatch')
  })

  it('paid after the order\'s 2 hours', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 3000)
    stub.pay(t.reference, { paid_at: new Date(t.order.createdAt.getTime() + 2 * 3_600_000 + 60_000).toISOString() })
    await h.webhook('charge.success', { reference: t.reference })
    const o = await h.orderOf(t.reference)
    expect(o).toMatchObject({ status: 'flagged', flagReason: 'late_payment' })
    expect(await balanceOf(m.userId)).toBe(0)
    expect(await alertsFor('payment_flagged', o.id)).toHaveLength(1)
  })

  it('paid after the order was abandoned (24 h without payment)', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 3000)
    clock.advance(25 * 3600)
    try {
      const gone = await h.reconcileUntil(t.reference, (x) => x.status === 'abandoned')
      // Checked once more before it was closed, and Paystack still said no payment
      expect(gone.lastVerifyStatus).toBe('abandoned')
      stub.pay(t.reference, { paid_at: new Date(ctx.now()).toISOString() })
      await h.webhook('charge.success', { reference: t.reference })
      const o = await h.orderOf(t.reference)
      expect(o).toMatchObject({ status: 'flagged', flagReason: 'late_payment' })
      expect(await balanceOf(m.userId)).toBe(0)
    } finally {
      clock.advance(-25 * 3600)
    }
  })

  it('a test payment while the site runs as production', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 3000)
    stub.pay(t.reference, { domain: 'test' })
    const production: AppContext = { ...ctx, config: { ...ctx.config, NODE_ENV: 'production' } }
    expect(await settle(production, t.reference, 'webhook')).toBe('flagged')
    const o = await h.orderOf(t.reference)
    expect(o).toMatchObject({ status: 'flagged', flagReason: 'test_payment', paystackDomain: 'test' })
    expect(await balanceOf(m.userId)).toBe(0)
    expect(await alertsFor('payment_flagged', o.id)).toHaveLength(1)
    // The same payment reported as live would have been credited
    const m2 = await webMember(h, { email: true })
    const t2 = await h.start(m2, 3000)
    stub.pay(t2.reference, { domain: 'live' })
    expect(await settle(production, t2.reference, 'webhook')).toBe('credited')
  })

  it('a suspended player', async () => {
    const { o } = await paidAndSettled({}, async (_t, userId) => {
      await db.update(users).set({ status: 'suspended' }).where(eq(users.id, userId))
    })
    expect(o.flagReason).toBe('account_suspended')
  })
})

describe('starting a payment', () => {
  it('a repeat press with the same key returns the same order and never calls Paystack twice; other values are refused', async () => {
    const m = await webMember(h, { email: true })
    const key = randomUUID()
    const first = await h.start(m, 1000, 'card', key)
    const initCalls = () => stub.calls.filter((c) => c.path === '/transaction/initialize').length
    const before = initCalls()
    const again = await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: key, rateId: first.order.rateId })
    expect(again.status).toBe(201)
    expect(again.body).toEqual({ reference: first.reference, authorizationUrl: first.authorizationUrl, naira: 1000, raffs: first.raffs, bonusRaffs: first.bonusRaffs, payBy: first.payBy })
    expect(initCalls()).toBe(before)
    const other = await m.post('/v1/topup', { naira: 2000, method: 'card', idempotencyKey: key, rateId: first.order.rateId })
    expect(other.status).toBe(400)
    expect(other.body.error.code).toBe('INVALID_INPUT')
    expect(await h.ordersOf(m.userId)).toHaveLength(1)
  })

  it('when initialize fails or times out the order is failed, the answer is 502, and the reference is never sent again', async () => {
    const m = await webMember(h, { email: true })
    const { rate } = await h.options(m)
    const key = randomUUID()
    stub.failInitialize.push(500)
    const res = await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: key, rateId: rate.id })
    expect(res.status).toBe(502)
    expect(res.body.error).toMatchObject({ code: 'NOT_READY', message: 'The payment could not start. Try again in a minute.' })
    const [failed] = await h.ordersOf(m.userId)
    expect(failed).toMatchObject({ status: 'failed', authorizationUrl: null })
    expect(failed!.initError).toMatch(/^unreachable: /)
    expect(failed!.initError).not.toContain('http')

    // The same key again: still failed, Paystack not called a second time for that reference
    const initCalls = () => stub.calls.filter((c) => c.path === '/transaction/initialize').length
    const before = initCalls()
    expect((await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: key, rateId: rate.id })).status).toBe(502)
    expect(initCalls()).toBe(before)

    // A timeout is a failure too
    paystackTestHooks.setTimeoutMs(300)
    stub.failInitialize.push('hang')
    try {
      expect((await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: randomUUID(), rateId: rate.id })).status).toBe(502)
    } finally {
      paystackTestHooks.setTimeoutMs(null)
    }
    expect((await h.ordersOf(m.userId)).filter((o) => o.status === 'failed')).toHaveLength(2)

    // A new key starts normally
    await h.start(m, 1000)
  })

  it('at most 5 pending orders an hour; failed ones do not count', async () => {
    const m = await webMember(h, { email: true })
    const { rate } = await h.options(m)
    stub.failInitialize.push(500, 500)
    for (let i = 0; i < 2; i++) expect((await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: randomUUID(), rateId: rate.id })).status).toBe(502)
    for (let i = 0; i < 5; i++) await h.start(m, 1000)
    const sixth = await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: randomUUID(), rateId: rate.id })
    expect(sixth.status).toBe(429)
    expect(sixth.body.error.code).toBe('RATE_LIMITED')
  })

  it('a price from an hour that has ended is refused with RATE_EXPIRED', async () => {
    const m = await webMember(h, { email: true })
    const { rate } = await h.options(m)
    clock.advance(3600)
    try {
      const res = await m.post('/v1/topup', { naira: 1000, method: 'card', idempotencyKey: randomUUID(), rateId: rate.id })
      expect(res.status).toBe(409)
      expect(res.body.error).toMatchObject({ code: 'RATE_EXPIRED', message: 'The price changed. Check the new amount and press Pay again.' })
      const fresh = await h.options(m)
      expect(fresh.rate.id).not.toBe(rate.id)
      const ok = await h.start(m, 1000)
      expect(ok.order.rateId).toBe(fresh.rate.id)
      expect(ok.order.nairaPerRaffKobo).toBe(fresh.rate.nairaPerRaffKobo)
    } finally {
      clock.advance(-3600)
    }
    expect(await h.ordersOf(m.userId)).toHaveLength(1)
  })

  it('a bonus only for an amount equal to a package, the larger percent when two packages share it; amounts outside the limits refused', async () => {
    await putSetting(db, 'sales.packages', [
      { naira: 2000, bonusPercent: 5, label: 'Small' },
      { naira: 2000, bonusPercent: 10, label: 'Ten' },
      { naira: 4000, bonusPercent: 15, label: null },
    ], null)
    try {
      const m = await webMember(h, { email: true })
      const { rate } = await h.options(m)
      const two = await h.start(m, 2000)
      const want = raffsAt(2000, rate.nairaPerRaffKobo, 10)
      expect(two).toMatchObject({ raffs: want.base + want.bonus, bonusRaffs: want.bonus })
      expect(two.order).toMatchObject({ bonusPercent: 10, packageLabel: 'Ten', baseRaffs: want.base, bonusRaffs: want.bonus })
      const custom = await h.start(m, 2500)
      expect(custom.order).toMatchObject({ bonusPercent: 0, bonusRaffs: 0, packageLabel: null, baseRaffs: raffsAt(2500, rate.nairaPerRaffKobo).base })

      for (const naira of [499, 500_001]) {
        const res = await m.post('/v1/topup', { naira, method: 'card', idempotencyKey: randomUUID(), rateId: rate.id })
        expect(res.status, String(naira)).toBe(400)
        expect(res.body.error.code).toBe('INVALID_INPUT')
      }
      expect((await m.post('/v1/topup', { naira: 1000.5, method: 'card', idempotencyKey: randomUUID(), rateId: rate.id })).status).toBe(400)
    } finally {
      await putSetting(db, 'sales.packages', [
        { naira: 1_000, bonusPercent: 0, label: null },
        { naira: 5_000, bonusPercent: 5, label: 'Popular' },
        { naira: 10_000, bonusPercent: 10, label: null },
        { naira: 25_000, bonusPercent: 15, label: 'Best value' },
      ], null)
    }
  })
})

describe('the referrer', () => {
  it('is told when a player they brought tops up; no commission is paid on a purchase', async () => {
    const referrer = await member(http)
    const m = await webMember(h, { email: true })
    await db.update(users).set({ referredByUserId: referrer.userId }).where(eq(users.id, m.userId))
    const t = await h.start(m, 1000)
    stub.pay(t.reference)
    await h.webhook('charge.success', { reference: t.reference })
    const o = await h.orderOf(t.reference)
    expect(o.status).toBe('paid')
    // One notice, counted on its inbox copy: enqueue writes one row per channel that reaches the player (spec 3.3)
    const told = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, referrer.userId), eq(notifications.templateKey, 'referral_topup'), eq(notifications.channel, 'inapp')))
    expect(told).toHaveLength(1)
    expect(told[0]!.dedupeKey).toBe(`referral-topup:purchase:${o.purchaseId}`)
    expect(await balanceOf(referrer.userId)).toBe(0)
  })
})

describe('the reconcile loop', () => {
  it('leaves an unpaid order pending until 24 h, then closes it; an order with no answer from Paystack is never closed unchecked', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    clock.advance(61)
    try {
      const checked = await h.reconcileUntil(t.reference, (x) => x.checkCount > 0)
      expect(checked).toMatchObject({ status: 'pending', lastVerifyStatus: 'abandoned' })
      stub.verifyDown.add(t.reference)
      clock.advance(24 * 3600)
      await reconcileOnce(ctx)
      expect((await h.orderOf(t.reference)).status).toBe('pending')
      stub.verifyDown.delete(t.reference)
      const gone = await h.reconcileUntil(t.reference, (x) => x.status === 'abandoned')
      expect(gone.purchaseId).toBeNull()
    } finally {
      clock.advance(-(24 * 3600 + 61))
    }
  })
})

describe('a refund or a dispute noted before the payment is credited', () => {
  it('a refund noted while the order was pending: the success is flagged refunded_or_disputed, never credited', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    await h.webhook('refund.processed', { transaction_reference: t.reference })
    expect((await h.orderOf(t.reference)).refundedAt).not.toBeNull()
    stub.pay(t.reference)
    await h.webhook('charge.success', { reference: t.reference })
    const o = await h.orderOf(t.reference)
    expect(o).toMatchObject({ status: 'flagged', flagReason: 'refunded_or_disputed', purchaseId: null })
    expect(o.flagDetail).toContain('a refund')
    expect(await balanceOf(m.userId)).toBe(0)
    expect(await purchaseLedger(m.userId)).toHaveLength(0)
    expect(await alertsFor('payment_flagged', o.id)).toHaveLength(1)
  })

  it('a dispute noted while the order was pending: the status poll flags it too', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    await h.webhook('charge.dispute.create', { transaction: { reference: t.reference } })
    stub.pay(t.reference)
    const res = await m.get(`/v1/topup/${t.reference}`)
    expect(res.body.status).toBe('flagged')
    const o = await h.orderOf(t.reference)
    expect(o).toMatchObject({ flagReason: 'refunded_or_disputed' })
    expect(o.flagDetail).toContain('dispute')
    expect(await balanceOf(m.userId)).toBe(0)
  })
})

describe('the 24 h rule needs an answer from Paystack', () => {
  const meta = { ipHash: null, userAgent: 'vitest', requestId: 'topup-test', route: 'test' }
  const paystackOn = (enabled: boolean) => saveIntegration(ctx, h.ownerId, 'paystack', { enabled }, meta)

  it('with Paystack switched off for a day nothing is closed; once it is back, a payment made on time is credited on the order\'s terms', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 5000, 'transfer')
    await paystackOn(false)
    clock.advance(25 * 3600)
    try {
      expect((await reconcileOnce(ctx)).abandoned).toBeUndefined()
      // The player's poll asks nothing, and must not count as a check
      await m.get(`/v1/topup/${t.reference}`)
      const waiting = await h.orderOf(t.reference)
      expect(waiting).toMatchObject({ status: 'pending', checkCount: 0, lastCheckedAt: null })

      await paystackOn(true)
      stub.pay(t.reference, { paid_at: new Date(t.order.createdAt.getTime() + 60_000).toISOString() })
      const o = await h.reconcileUntil(t.reference, (x) => x.status !== 'pending')
      expect(o).toMatchObject({ status: 'paid', creditedRaffs: t.raffs })
      expect(await balanceOf(m.userId)).toBe(t.raffs)
    } finally {
      await paystackOn(true)
      clock.advance(-25 * 3600)
    }
  })

  it('a key Paystack refuses (401) for a day closes nothing; a 400 for the reference is an answer and closes it', async () => {
    const m = await webMember(h, { email: true })
    const rolled = await h.start(m, 5000)
    const unknown = await h.start(m, 1000)
    stub.verifyFails.set(rolled.reference, 401)
    stub.verifyFails.set(unknown.reference, 400)
    clock.advance(25 * 3600)
    try {
      const gone = await h.reconcileUntil(unknown.reference, (x) => x.status === 'abandoned')
      expect(gone.lastVerifyStatus).toBe('error:rejected:400')
      const kept = await h.orderOf(rolled.reference)
      expect(kept.status).toBe('pending')
      expect(kept.lastVerifyStatus).toBe('error:rejected:401')
      expect(kept.lastCheckedAt!.getTime()).toBeGreaterThanOrEqual(kept.createdAt.getTime() + 24 * 3_600_000)

      // The key is fixed: the payment made on time is credited, bonus and all
      stub.verifyFails.delete(rolled.reference)
      stub.pay(rolled.reference, { paid_at: new Date(rolled.order.createdAt.getTime() + 60_000).toISOString() })
      const o = await h.reconcileUntil(rolled.reference, (x) => x.status !== 'pending')
      expect(o).toMatchObject({ status: 'paid', creditedRaffs: rolled.raffs })
      expect(rolled.bonusRaffs).toBeGreaterThan(0)
    } finally {
      stub.verifyFails.clear()
      clock.advance(-25 * 3600)
    }
  })

  it('an order closed anyway, then paid inside its 2 hours, is credited on its terms; paid later it is flagged late_payment', async () => {
    const m = await webMember(h, { email: true })
    const onTime = await h.start(m, 5000)
    const late = await h.start(m, 5000)
    await db.update(paymentOrders).set({ status: 'abandoned' }).where(eq(paymentOrders.id, onTime.order.id))
    await db.update(paymentOrders).set({ status: 'abandoned' }).where(eq(paymentOrders.id, late.order.id))
    stub.pay(onTime.reference, { paid_at: new Date(onTime.order.createdAt.getTime() + 60_000).toISOString() })
    stub.pay(late.reference, { paid_at: new Date(late.order.creditUntil.getTime() + 60_000).toISOString() })
    await h.webhook('charge.success', { reference: onTime.reference })
    await h.webhook('charge.success', { reference: late.reference })
    expect(await h.orderOf(onTime.reference)).toMatchObject({ status: 'paid', creditedRaffs: onTime.raffs })
    const flagged = await h.orderOf(late.reference)
    expect(flagged).toMatchObject({ status: 'flagged', flagReason: 'late_payment' })
    expect(flagged.flagDetail).toContain('closed after 24 hours')
    expect(await balanceOf(m.userId)).toBe(onTime.raffs)
  })

  it('an order Paystack keeps failing on is closed after 7 days, so it cannot hold the queue for ever', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    stub.verifyFails.set(t.reference, 401)
    const days = ABANDON_ANYWAY_AFTER_MS / 1000 + 60
    clock.advance(days)
    try {
      const gone = await h.reconcileUntil(t.reference, (x) => x.status === 'abandoned')
      expect(gone.lastVerifyStatus).toBe('error:rejected:401')
    } finally {
      stub.verifyFails.clear()
      clock.advance(-days)
    }
  })
})

describe('a pass while Paystack is slow', () => {
  it('starts no new verify once its time budget is spent; the rest wait for the next pass', async () => {
    const m = await webMember(h, { email: true })
    const orders = [await h.start(m, 1000), await h.start(m, 1000), await h.start(m, 1000), await h.start(m, 1000)]
    for (const t of orders) stub.pay(t.reference)
    clock.advance(61)
    stub.beforeVerify = () => new Promise<void>((resolve) => setTimeout(resolve, 150))
    try {
      const counts = await reconcileOnce(ctx, { budgetMs: 200 })
      const verified = Object.entries(counts).filter(([k]) => k !== 'deferred' && k !== 'abandoned').reduce((n, [, v]) => n + v, 0)
      expect(verified).toBeLessThanOrEqual(2)
      expect(counts.deferred).toBeGreaterThanOrEqual(2)
    } finally {
      stub.beforeVerify = null
    }
    // The next passes finish the job
    for (const t of orders) await h.reconcileUntil(t.reference, (x) => x.status === 'paid')
  })
})

describe('an order in the first reference form (rw_), made before the RAFF- prefix', () => {
  /** A pending rw_ order as createOrder made it before the change, and the payment page Paystack opened for it */
  async function legacyOrder(m: Member<number | null>, naira = 1000): Promise<PaymentOrderRow> {
    const { rate } = await h.options(m)
    const reference = `rw_${randomUUID().replace(/-/g, '')}`
    const now = ctx.now()
    const [order] = await db
      .insert(paymentOrders)
      .values({
        userId: m.userId,
        reference,
        idempotencyKey: randomUUID(),
        method: 'card',
        nairaKobo: naira * 100,
        rateId: rate.id,
        nairaPerRaffKobo: rate.nairaPerRaffKobo,
        baseRaffs: raffsAt(naira, rate.nairaPerRaffKobo).base,
        bonusRaffs: 0,
        status: 'pending',
        paystackEmail: `u${m.userId.replace(/-/g, '')}@pay.app.raffwin.test`,
        authorizationUrl: `https://checkout.paystack.test/acc_${reference.slice(3, 15)}`,
        accessCode: `acc_${reference.slice(3, 15)}`,
        initializedAt: new Date(now),
        creditUntil: new Date(now + 2 * 3_600_000),
        createdAt: new Date(now),
        updatedAt: new Date(now),
      })
      .returning()
    stub.initialized.set(reference, {
      email: order!.paystackEmail,
      amount: naira * 100,
      currency: 'NGN',
      reference,
      callback_url: `${APP_URL}wallet/topup/done`,
      channels: ['card'],
      metadata: { userId: m.userId, orderId: order!.id },
    })
    return order!
  }

  it('the webhook stores and settles it, and notes its refund and dispute', async () => {
    const m = await webMember(h)
    const o = await legacyOrder(m)
    stub.pay(o.reference)
    expect((await h.webhook('charge.success', { reference: o.reference })).status).toBe(200)
    expect(await h.orderOf(o.reference)).toMatchObject({ status: 'paid', settledVia: 'webhook', creditedRaffs: o.baseRaffs })
    expect(await balanceOf(m.userId)).toBe(o.baseRaffs)
    expect(await db.select().from(purchases).where(eq(purchases.reference, o.reference))).toHaveLength(1)

    await h.webhook('refund.processed', { transaction_reference: o.reference, amount: o.nairaKobo })
    await h.webhook('charge.dispute.create', { transaction: { reference: o.reference } })
    const after = await h.orderOf(o.reference)
    expect(after.refundedAt).not.toBeNull()
    expect(after.disputedAt).not.toBeNull()
    expect(await alertsFor('payment_refunded', o.id)).toHaveLength(1)
    expect(await alertsFor('payment_disputed', o.id)).toHaveLength(1)
    const events = await db.select().from(paymentEvents).where(eq(paymentEvents.reference, o.reference))
    expect(events.map((e) => e.event).sort()).toEqual(['charge.dispute.create', 'charge.success', 'refund.processed'])
    expect(events.every((e) => e.orderId === o.id)).toBe(true)
  })

  it('the status poll settles it', async () => {
    const m = await webMember(h)
    const o = await legacyOrder(m)
    expect((await m.get(`/v1/topup/${o.reference}`)).body).toMatchObject({ status: 'pending' })
    stub.pay(o.reference)
    clock.advance(6)
    const done = await m.get(`/v1/topup/${o.reference}`)
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ status: 'paid', raffs: o.baseRaffs, balance: o.baseRaffs })
    expect((await h.orderOf(o.reference)).settledVia).toBe('status')
  })

  it('the reconcile loop settles it', async () => {
    const m = await webMember(h)
    const o = await legacyOrder(m)
    stub.pay(o.reference)
    clock.advance(61)
    const settled = await h.reconcileUntil(o.reference, (x) => x.status === 'paid')
    expect(settled.settledVia).toBe('reconcile')
    expect(await balanceOf(m.userId)).toBe(o.baseRaffs)
  })
})

describe('the database rule on references', () => {
  it('refuses an order whose reference is neither RAFF-<32 upper hex> nor rw_<32 lower hex>', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    const hex = '0123456789ABCDEF'.repeat(2)
    for (const reference of [`OTHER-${hex}`, `WAL-${hex}`, `ip_${hex.toLowerCase()}`, `raff-${hex.toLowerCase()}`, `RAFF-${hex.toLowerCase()}`, `RAFF-${hex.slice(1)}`, `rw_${hex}`, `rw_${hex.toLowerCase()}0`]) {
      const refused = await db
        .insert(paymentOrders)
        .values({ ...t.order, id: randomUUID(), reference, idempotencyKey: randomUUID() })
        .then(
          () => null,
          (e: unknown) => e as { cause?: { constraint?: string }; constraint?: string },
        )
      expect(refused, reference).not.toBeNull()
      expect(refused!.cause?.constraint ?? refused!.constraint, reference).toBe('payment_orders_reference')
    }
  })
})

it('orders and events can never be deleted', async () => {
  const m = await webMember(h, { email: true })
  const t = await h.start(m, 1000)
  await expect(db.delete(paymentOrders).where(eq(paymentOrders.id, t.order.id))).rejects.toThrow()
})
