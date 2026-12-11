/**
 * Promotions (owner, 11 Dec): the money guard warns, it does not have to
 * block. A super admin may publish a raffle below its target, or tell an open
 * raffle to draw its prizes whatever sells; what it loses is recorded as
 * marketing cost when it is drawn, and shows in Finance.
 */
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { drawRuleText, promoLoss, type Fallback, type GuardMode, type Raffle, type RafflePlan } from '@raffwin/shared'
import type { AdminFinance, AdminRaffle } from '@raffwin/shared/admin-types'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminUsers, marketingCosts, rafflePrizes, raffles } from '../src/db/schema'
import { newDrawSeed, settleRaffle } from '../src/services/draw'
import { createRaffle, credit, member as open } from './fixtures'
import { contactProof, initData, nigerianPhone, telegramId, testApp } from './helpers'

const { http, db, ctx } = testApp()

async function admin(role: 'super_admin' | 'raffle_manager' = 'super_admin') {
  const tg = telegramId()
  const [a] = await db
    .insert(adminUsers)
    .values({ name: 'Promo Admin', username: `promo_${tg}`, telegramUsername: `promo${tg}`, telegramId: tg, role, passwordHash: await hashPassword('x'.repeat(16)) })
    .returning({ id: adminUsers.id })
  const ticket = await issueTicket(ctx, a!.id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { authorization: `Bearer ${res.body.token as string}` }
}

/** A locked plan: an entry of 10 Raffs brings in ₦100, the prizes and delivery cost ₦72,000 */
function plan(threshold: number, fallback: Fallback = 'airtime', mode: GuardMode = 'dated'): RafflePlan {
  return {
    version: 1,
    mode,
    fallback,
    threshold,
    maxPerPlayer: threshold,
    marginPct: 30,
    baseNairaPerRaff: 10,
    floorNairaPerRaff: 10,
    feePct: 0,
    referralPct: 0,
    freePct: 0,
    netPerEntryNaira: 100,
    prizeCostNaira: 70_000,
    deliveryNaira: 2_000,
    costNaira: 72_000,
    breakEvenEntries: 720,
    targetEntries: 936,
    minRewardNaira: 100,
    lockedAt: new Date().toISOString(),
  }
}

async function guardedRaffle(p: RafflePlan) {
  const { seed, commitment } = newDrawSeed()
  return createRaffle(db, { entryPriceRaffs: 10, entriesTarget: p.threshold * 2, mode: p.mode, threshold: p.threshold, fallback: p.fallback, plan: p, drawSeed: seed, seedCommitment: commitment })
}

async function buy(raffleId: string, qty: number) {
  const m = await open(http)
  expect((await m.put('/v1/phone', { contactProof: contactProof(m.telegramId, nigerianPhone().slice(1)) })).status).toBe(200)
  await credit(db, m.userId, qty * 10)
  const res = await m.post('/v1/entries', { raffleId, qty, idempotencyKey: randomUUID() })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return m
}

const closeNow = (id: string) => db.update(raffles).set({ deadline: new Date(Date.now() - 1000) }).where(eq(raffles.id, id))

const draft = (over: Record<string, unknown> = {}) => ({
  prizeName: 'Promo phone',
  category: 'Phones',
  kind: 'phone',
  marketPriceNaira: 180_000,
  entryPriceRaffs: 50,
  entriesTarget: 100,
  deadline: new Date(Date.now() + 3 * 86_400_000).toISOString(),
  prizes: [{ position: 1, prizeItem: 'Promo phone', prizeType: 'physical', costNaira: 150_000 }],
  mode: 'sell_out',
  fallback: 'refund',
  deliveryNaira: 2_000,
  ...over,
})

describe('promotions', () => {
  it('works out the loss from the base price, after fees, referrals and free Raffs', () => {
    expect(promoLoss(plan(50), 10, 10)).toEqual({ lossNaira: 71_000, incomeNaira: 1_000, costNaira: 72_000 })
    expect(promoLoss({ ...plan(50), feePct: 10, referralPct: 10, freePct: 0 }, 100, 10).incomeNaira).toBe(8_100)
    expect(promoLoss(plan(50), 1_000, 10).lossNaira).toBe(0)
    expect(drawRuleText({ prizeName: 'x', entriesTarget: 100, mode: 'dated', threshold: 80, fallback: 'airtime', drawsAnyway: true }, 5)).toMatch(/^The draw happens at the deadline/)
    expect(drawRuleText({ prizeName: 'x', entriesTarget: 100, mode: 'sell_out', threshold: 100, fallback: 'refund', drawsAnyway: true }, 5)).toMatch(/drawn anyway at the deadline/)
  })

  it('warns about a raffle below its target and lets only a super admin publish it as a promotion', async () => {
    const boss = await admin()
    const manager = await admin('raffle_manager')
    const created = await http.post('/admin/v1/raffles').set(boss).send(draft())
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const r = created.body as AdminRaffle
    expect(r.check?.problem).toBeNull()
    expect(r.check?.warning?.text).toMatch(/do not pay for the prizes/)
    expect(r.check?.warning?.lossAtThresholdNaira).toBeGreaterThan(0)
    expect(r.check?.warning?.worstLossNaira).toBeGreaterThan(r.check?.warning?.lossAtThresholdNaira ?? 0)

    // Without the promotion: refused, with the reason why
    const plain = await http.post(`/admin/v1/raffles/${r.id}/open`).set(boss)
    expect(plain.status).toBe(400)
    expect(plain.body.error.message).toMatch(/as a promotion/)
    expect((await http.post(`/admin/v1/raffles/${r.id}/open`).set(manager).send({ promo: { reason: 'launch week' } })).status).toBe(403)
    expect((await http.post(`/admin/v1/raffles/${r.id}/open`).set(boss).send({ promo: { reason: '' } })).status).toBe(400)

    const opened = await http.post(`/admin/v1/raffles/${r.id}/open`).set(boss).send({ promo: { reason: 'launch week' } })
    expect(opened.status, JSON.stringify(opened.body)).toBe(200)
    expect((opened.body as AdminRaffle).plan?.promo).toMatchObject({ reason: 'launch week' })

    // Players are told the prizes are drawn whatever sells
    const player = await open(http)
    const seen = (await player.get(`/v1/raffles/${r.id}`)).body as Raffle
    expect(seen.guard?.drawsAnyway).toBe(true)

    // A live promotion can still be edited, but its prizes may not cost more than approved
    expect((await http.put(`/admin/v1/raffles/${r.id}`).set(boss).send(draft({ description: 'Launch week special' }))).status).toBe(200)
    const dearer = await http.put(`/admin/v1/raffles/${r.id}`).set(boss).send(draft({ prizes: [{ position: 1, prizeItem: 'Promo phone', prizeType: 'physical', costNaira: 300_000 }] }))
    expect(dearer.status).toBe(400)
    expect(dearer.body.error.message).toMatch(/approved/)
  })

  it('draws an open raffle that fell short when told to, and records the loss as marketing cost', async () => {
    const boss = await admin()
    const manager = await admin('raffle_manager')
    const raffle = await guardedRaffle(plan(50, 'airtime'))
    await buy(raffle.id, 6)
    await buy(raffle.id, 4)

    expect((await http.post(`/admin/v1/raffles/${raffle.id}/draw-anyway`).set(manager).send({ reason: 'promote the app' })).status).toBe(403)
    const set = await http.post(`/admin/v1/raffles/${raffle.id}/draw-anyway`).set(boss).send({ reason: 'promote the app' })
    expect(set.status, JSON.stringify(set.body)).toBe(200)
    expect((set.body as AdminRaffle).plan?.promo?.reason).toBe('promote the app')
    // Once players are told, it is not taken back or repeated
    expect((await http.post(`/admin/v1/raffles/${raffle.id}/draw-anyway`).set(boss).send({ reason: 'again please' })).status).toBe(400)

    await closeNow(raffle.id)
    expect(await settleRaffle(ctx, raffle.id)).toBe('drawn')
    const [row] = await db.select().from(raffles).where(eq(raffles.id, raffle.id))
    expect(row?.outcome).toEqual({ type: 'prizes', sold: 10, marketingNaira: 71_000 })
    const prizes = await db.select().from(rafflePrizes).where(eq(rafflePrizes.raffleId, raffle.id))
    expect(prizes.every((p) => p.winnerUserId)).toBe(true)

    const [cost] = await db.select().from(marketingCosts).where(eq(marketingCosts.raffleId, raffle.id))
    expect(cost).toMatchObject({ amountNaira: 71_000, costNaira: 72_000, incomeNaira: 1_000, sold: 10, reason: 'promote the app' })

    const fin = (await http.get('/admin/v1/finance').set(boss)).body as AdminFinance
    expect(fin.marketing.find((m) => m.raffleId === raffle.id)).toMatchObject({ amountNaira: 71_000, reason: 'promote the app', approvedBy: 'Promo Admin' })
    expect(fin.raffles.find((x) => x.id === raffle.id)?.marketingNaira).toBe(71_000)
    expect(fin.totals.marketingNaira).toBeGreaterThanOrEqual(71_000)

    // A marketing cost is a money record: never edited
    await expect(db.update(marketingCosts).set({ amountNaira: 1 }).where(eq(marketingCosts.raffleId, raffle.id))).rejects.toThrow()
  })

  it('still refunds a promotion with fewer than 5 entries', async () => {
    const raffle = await guardedRaffle({ ...plan(50, 'airtime'), promo: { at: new Date().toISOString(), byAdminId: null, reason: 'test' } })
    await buy(raffle.id, 3)
    await closeNow(raffle.id)
    expect(await settleRaffle(ctx, raffle.id)).toBe('cancelled')
    expect(await db.select().from(marketingCosts).where(eq(marketingCosts.raffleId, raffle.id))).toEqual([])
  })
})
