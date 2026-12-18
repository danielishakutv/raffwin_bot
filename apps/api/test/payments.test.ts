/**
 * In-app payments for the admin (spec 2, 8.2.8, 8.2.11): the list, one order,
 * recheck, resolve (credit or refunded, once), and the fees summary.
 */
import { randomUUID } from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { resolvePayment } from '../src/admin/payments'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminUsers, auditLog, ledger, paymentOrders, purchases, users } from '../src/db/schema'
import { putSetting } from '../src/services/settings'
import { webMember } from './fixtures'
import { initData, telegramId } from './helpers'
import { topupHarness } from './topup-harness'

const h = await topupHarness('payments')
const { http, db, stub } = h

async function admin(role: string) {
  const tg = telegramId()
  const [row] = await db
    .insert(adminUsers)
    .values({ telegramId: tg, telegramUsername: `tg${tg}`, username: `u${tg}`, name: `${role} admin`, role, passwordHash: await hashPassword('pw') })
    .returning({ id: adminUsers.id })
  const id = row!.id
  const ticket = await issueTicket(h.ctx, id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const token = res.body.token as string
  return {
    id,
    get: (path: string) => http.get(`/admin/v1${path}`).set('authorization', `Bearer ${token}`),
    post: (path: string, body: object = {}) => http.post(`/admin/v1${path}`).set('authorization', `Bearer ${token}`).send(body),
  }
}

const boss = await admin('super_admin')
const finance = await admin('finance')
const viewer = await admin('viewer')

const balanceOf = async (userId: string) => (await db.select({ b: users.balanceCache }).from(users).where(eq(users.id, userId)))[0]!.b
const audits = (targetId: string) => db.select().from(auditLog).where(and(eq(auditLog.targetId, targetId), eq(auditLog.action, 'payments.resolve')))

/** An order whose payment arrived with a different amount: flagged amount_mismatch */
async function flaggedOrder(paidKobo = 600_000) {
  const m = await webMember(h, { email: true })
  const t = await h.start(m, 5000)
  stub.pay(t.reference, { amount: paidKobo, fees: 9_000 })
  await h.webhook('charge.success', { reference: t.reference })
  const o = await h.orderOf(t.reference)
  expect(o).toMatchObject({ status: 'flagged', flagReason: 'amount_mismatch' })
  return { m, t, o }
}

describe('reading payments', () => {
  it('finance lists and filters orders and opens one with its events; a viewer cannot', async () => {
    const { o, t } = await flaggedOrder()
    const list = await finance.get('/payments?status=flagged')
    expect(list.status, JSON.stringify(list.body)).toBe(200)
    expect(list.body.items.every((p: { status: string }) => p.status === 'flagged')).toBe(true)
    expect(list.body.items.some((p: { id: string }) => p.id === o.id)).toBe(true)

    const found = await finance.get(`/payments?q=${t.reference}`)
    expect(found.body.items).toHaveLength(1)
    expect(found.body.items[0]).toMatchObject({ id: o.id, reference: t.reference, naira: 5000, flagReason: 'amount_mismatch', creditedRaffs: null })

    const one = await finance.get(`/payments/${o.id}`)
    expect(one.status).toBe(200)
    expect(one.body).toMatchObject({ id: o.id, paidNaira: 6000, paidCurrency: 'NGN', feesNaira: 90, settledVia: 'webhook', resolution: null })
    expect(one.body.events).toEqual([{ event: 'charge.success', receivedAt: expect.any(String) }])

    expect((await viewer.get('/payments')).status).toBe(403)
    expect((await viewer.get(`/payments/${o.id}`)).status).toBe(403)
    expect((await finance.get(`/payments/${randomUUID()}`)).status).toBe(404)
    expect((await finance.get('/payments/not-a-uuid')).status).toBe(404)
  })

  it('finds an order by its reference pasted in either case, in both reference forms', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    expect(t.reference).toMatch(/^RAFF-[0-9A-F]{32}$/)
    const mixed = `raff-${t.reference.slice(5, 20).toLowerCase()}${t.reference.slice(20)}`
    for (const q of [t.reference, t.reference.toLowerCase(), mixed, `  ${t.reference.toLowerCase()}  `]) {
      const found = await finance.get(`/payments?q=${encodeURIComponent(q)}`)
      expect(found.status, q).toBe(200)
      expect(found.body.items.map((p: { id: string }) => p.id), q).toEqual([t.order.id])
    }

    // An order made before the RAFF- prefix (rw_ and lower-case hex), pasted in capitals
    const legacy = `rw_${randomUUID().replace(/-/g, '')}`
    const [old] = await db
      .insert(paymentOrders)
      .values({ ...t.order, id: randomUUID(), reference: legacy, idempotencyKey: randomUUID() })
      .returning({ id: paymentOrders.id })
    for (const q of [legacy, legacy.toUpperCase()]) {
      const found = await finance.get(`/payments?q=${encodeURIComponent(q)}`)
      expect(found.body.items.map((p: { id: string }) => p.id), q).toEqual([old!.id])
    }

    // Another business's reference finds nothing
    const other = await finance.get(`/payments?q=${encodeURIComponent(`OTHER-${t.reference.slice(5)}`)}`)
    expect(other.status).toBe(200)
    expect(other.body.items).toEqual([])
  })

  it('pages with a cursor, newest first', async () => {
    const m = await webMember(h, { email: true })
    for (let i = 0; i < 3; i++) await h.start(m, 1000)
    const first = await finance.get(`/payments?q=${m.username}&limit=2`)
    expect(first.body.items).toHaveLength(2)
    expect(first.body.nextCursor).toEqual(expect.any(String))
    const second = await finance.get(`/payments?q=${m.username}&limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`)
    expect(second.body.items).toHaveLength(1)
    expect(second.body.nextCursor).toBeNull()
    const ids = [...first.body.items, ...second.body.items].map((p: { id: string }) => p.id)
    expect(new Set(ids).size).toBe(3)
  })
})

describe('recheck', () => {
  it('settles a paid order now, audited; finance may not', async () => {
    const m = await webMember(h, { email: true })
    const t = await h.start(m, 1000)
    stub.pay(t.reference)
    expect((await finance.post(`/payments/${t.order.id}/recheck`)).status).toBe(403)
    const res = await boss.post(`/payments/${t.order.id}/recheck`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ outcome: 'credited', payment: { status: 'paid', settledVia: 'admin', creditedRaffs: t.raffs } })
    expect(await balanceOf(m.userId)).toBe(t.raffs)
    const rows = await db.select().from(auditLog).where(and(eq(auditLog.targetId, t.order.id), eq(auditLog.action, 'payments.recheck')))
    expect(rows).toHaveLength(1)
    const again = await boss.post(`/payments/${t.order.id}/recheck`)
    expect(again.body.outcome).toBe('already')
    expect(await balanceOf(m.userId)).toBe(t.raffs)
  })
})

describe('resolve', () => {
  it('credit: what was actually paid at this hour\'s price, no bonus, through the one purchase insert; a second resolve is refused', async () => {
    const { m, o, t } = await flaggedOrder(600_000)
    expect((await finance.post(`/payments/${o.id}/resolve`, { action: 'credit', reason: 'Paid more than asked, credit it' })).status).toBe(403)
    const short = await boss.post(`/payments/${o.id}/resolve`, { action: 'credit', reason: 'ok' })
    expect(short.status).toBe(400)

    const { rate } = await h.options(m)
    const res = await boss.post(`/payments/${o.id}/resolve`, { action: 'credit', reason: 'Paid ₦6,000 for a ₦5,000 order; credit what was paid' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const base = Math.floor(600_000 / rate.nairaPerRaffKobo)
    expect(res.body).toMatchObject({ status: 'resolved_credited', resolution: 'credit', creditedRaffs: base, settledVia: 'admin', resolvedBy: 'super_admin admin' })
    expect(await balanceOf(m.userId)).toBe(base)

    const [p] = await db.select().from(purchases).where(eq(purchases.reference, t.reference))
    expect(p).toMatchObject({ quoteId: o.id, origin: 'in_app', nairaKobo: 600_000, rateId: rate.id, nairaPerRaffKobo: rate.nairaPerRaffKobo, baseRaffs: base, bonusRaffs: 0, raffs: base, telegramId: null })
    const rows = await db.select().from(ledger).where(and(eq(ledger.userId, m.userId), eq(ledger.type, 'purchase')))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ raffs: base, referenceType: 'purchase', referenceId: p!.id })
    expect(await audits(o.id)).toHaveLength(1)

    const second = await boss.post(`/payments/${o.id}/resolve`, { action: 'refunded', reason: 'Trying to resolve this one twice' })
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('ALREADY_CLAIMED')
    expect(await balanceOf(m.userId)).toBe(base)
    expect(await audits(o.id)).toHaveLength(1)

    // The player can see it as credited
    const status = await m.get(`/v1/topup/${t.reference}`)
    expect(status.body).toMatchObject({ status: 'resolved_credited', raffs: base, bonusRaffs: 0, balance: base, message: 'Your Raffs are in your balance.' })
  })

  it('refunded: the reason is recorded and nothing is credited', async () => {
    const { m, o } = await flaggedOrder(300_000)
    const res = await boss.post(`/payments/${o.id}/resolve`, { action: 'refunded', reason: 'Refunded in the Paystack dashboard on request' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ status: 'resolved_refunded', resolution: 'refunded', resolveReason: 'Refunded in the Paystack dashboard on request', creditedRaffs: null })
    expect(await balanceOf(m.userId)).toBe(0)
    expect(await db.select().from(purchases).where(eq(purchases.quoteId, o.id))).toHaveLength(0)
    const [a] = await audits(o.id)
    expect(a?.after).toMatchObject({ status: 'resolved_refunded' })
    expect((await boss.post(`/payments/${o.id}/resolve`, { action: 'credit', reason: 'Changed my mind about it' })).body.error.code).toBe('ALREADY_CLAIMED')
  })

  it('refuses to credit when Paystack no longer says success, or reported a refund; refuses an order that is not flagged', async () => {
    const reversed = await flaggedOrder()
    stub.answer(reversed.t.reference, { ...stub.transactions.get(reversed.t.reference), status: 'reversed' })
    const r1 = await boss.post(`/payments/${reversed.o.id}/resolve`, { action: 'credit', reason: 'Credit what the player paid' })
    expect(r1.status).toBe(409)
    expect(r1.body.error.code).toBe('NOT_READY')
    expect(r1.body.error.message).toContain('reversed')

    const refunded = await flaggedOrder()
    await h.webhook('refund.processed', { transaction_reference: refunded.t.reference })
    const r2 = await boss.post(`/payments/${refunded.o.id}/resolve`, { action: 'credit', reason: 'Credit what the player paid' })
    expect(r2.status).toBe(409)
    expect(r2.body.error.message).toContain('refund')
    expect(await balanceOf(refunded.m.userId)).toBe(0)

    const m = await webMember(h, { email: true })
    const pending = await h.start(m, 1000)
    const r3 = await boss.post(`/payments/${pending.order.id}/resolve`, { action: 'refunded', reason: 'Nothing to resolve here at all' })
    expect(r3.status).toBe(409)
    expect(r3.body.error.code).toBe('NOT_READY')
    // The flagged orders stay flagged
    expect((await h.orderOf(reversed.t.reference)).status).toBe('flagged')
  })

  it('refuses to credit a disputed payment, and a refund or dispute noted while Paystack was being asked', async () => {
    const disputed = await flaggedOrder()
    await h.webhook('charge.dispute.create', { transaction: { reference: disputed.t.reference } })
    const verifiesBefore = stub.verifyCount(disputed.t.reference)
    const r1 = await boss.post(`/payments/${disputed.o.id}/resolve`, { action: 'credit', reason: 'Credit what the player paid' })
    expect(r1.status).toBe(409)
    expect(r1.body.error).toMatchObject({ code: 'NOT_READY' })
    expect(r1.body.error.message).toContain('dispute')
    // Refused before Paystack was asked
    expect(stub.verifyCount(disputed.t.reference)).toBe(verifiesBefore)
    // Recording that it was refunded is still possible
    const r2 = await boss.post(`/payments/${disputed.o.id}/resolve`, { action: 'refunded', reason: 'Chargeback lost, money went back' })
    expect(r2.status, JSON.stringify(r2.body)).toBe(200)

    // A refund webhook lands while the admin's verify is in flight: the locked row is checked again
    const racing = await flaggedOrder()
    stub.beforeVerify = async (reference) => {
      if (reference === racing.t.reference) await db.update(paymentOrders).set({ refundedAt: new Date(h.ctx.now()) }).where(eq(paymentOrders.id, racing.o.id))
    }
    try {
      const r3 = await boss.post(`/payments/${racing.o.id}/resolve`, { action: 'credit', reason: 'Credit what the player paid' })
      expect(r3.status).toBe(409)
      expect(r3.body.error.message).toContain('refund')
    } finally {
      stub.beforeVerify = null
    }
    expect(await balanceOf(racing.m.userId)).toBe(0)
    expect(await db.select().from(purchases).where(eq(purchases.reference, racing.t.reference))).toHaveLength(0)
    expect((await h.orderOf(racing.t.reference)).status).toBe('flagged')
  })

  it('above the sales maximum only a super admin may credit', async () => {
    await putSetting(db, 'sales.max_naira', 5_500, null)
    try {
      const { o, m } = await flaggedOrder(600_000)
      await expect(resolvePayment(h.ctx, { id: finance.id, isSuper: false }, o.id, { action: 'credit', reason: 'Credit what the player paid' }, null)).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(await balanceOf(m.userId)).toBe(0)
      const done = await resolvePayment(h.ctx, { id: boss.id, isSuper: true }, o.id, { action: 'credit', reason: 'Credit what the player paid' }, null)
      expect(done.status).toBe('resolved_credited')
    } finally {
      await putSetting(db, 'sales.max_naira', 500_000, null)
    }
  })
})

describe('summary', () => {
  it('Paystack fees on credited payments and the naira sitting in flagged ones', async () => {
    // A period of its own: the other tests' orders are all before it
    h.clock.advance(600)
    const from = new Date(h.ctx.now() - 1000).toISOString()
    const m = await webMember(h, { email: true })
    const paid = await h.start(m, 2000)
    stub.pay(paid.reference, { fees: 3_000 })
    await h.webhook('charge.success', { reference: paid.reference })
    await flaggedOrder(700_000)
    const to = new Date(h.ctx.now() + 60_000).toISOString()
    const res = await finance.get(`/payments/summary?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toEqual({ paystackFeesNaira: 30, feesKnownFor: 1, flaggedNaira: 7000, paidCount: 1, paidNaira: 2000 })
    expect((await viewer.get('/payments/summary')).status).toBe(403)
    const all = await finance.get('/payments/summary')
    expect(all.body.paidCount).toBeGreaterThanOrEqual(1)
  })
})

it('every resolve leaves an audit row naming the admin', async () => {
  const [row] = await db.select().from(auditLog).where(eq(auditLog.action, 'payments.resolve')).orderBy(desc(auditLog.seq)).limit(1)
  expect(row?.adminId).toEqual(expect.any(String))
})
