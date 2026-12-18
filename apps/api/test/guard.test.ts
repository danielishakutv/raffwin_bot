/**
 * The money guard (owner, 10 Dec): a raffle opens only if the entries it waits
 * for pay for its prizes, delivery and a 30% margin; one player holds at most
 * 15% of them; a sell-out raffle draws minutes after its last entry; below the
 * threshold at the deadline it refunds, or at most 3 players share the pool
 * (what came in less the margin) as airtime, data or Raffs.
 */
import { createHash, randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { consolationPool, evaluateGuard, eligibleShapes, maxEntriesPerPlayer, type Fallback, type GuardMode, type Raffle, type RafflePlan } from '@raffwin/shared'
import type { AdminGuard, AdminRaffle, AdminReward } from '@raffwin/shared/admin-types'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminUsers, consolationRewards, entries, ledger, notifications, raffles, users } from '../src/db/schema'
import { newDrawSeed, settleRaffle } from '../src/services/draw'
import { post } from '../src/services/ledger'
import { createRaffle, credit, member as open } from './fixtures'
import { contactProof, initData, nigerianPhone, telegramId, testApp } from './helpers'

const { http, db, ctx } = testApp()

async function member() {
  const m = await open(http)
  const res = await m.put('/v1/phone', { contactProof: contactProof(m.telegramId, nigerianPhone().slice(1)) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return m
}
type Member = Awaited<ReturnType<typeof member>>

async function admin(role: 'super_admin' | 'raffle_manager' | 'finance' = 'super_admin') {
  const tg = telegramId()
  const [a] = await db
    .insert(adminUsers)
    .values({ name: 'Guard Admin', username: `guard_${tg}`, telegramUsername: `guard${tg}`, telegramId: tg, role, passwordHash: await hashPassword('x'.repeat(16)) })
    .returning({ id: adminUsers.id })
  const ticket = await issueTicket(ctx, a!.id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { authorization: `Bearer ${res.body.token as string}` }
}

/** A locked plan as opening would write it: an entry nets ₦100, 30% margin */
function plan(threshold: number, fallback: Fallback = 'airtime', mode: GuardMode = 'dated', maxPerPlayer = threshold): RafflePlan {
  return {
    version: 1,
    mode,
    fallback,
    threshold,
    maxPerPlayer,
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

async function guardedRaffle(p: RafflePlan, overrides: Parameters<typeof createRaffle>[1] = {}) {
  const { seed, commitment } = newDrawSeed()
  return createRaffle(db, { entryPriceRaffs: 10, entriesTarget: p.mode === 'sell_out' ? p.threshold : p.threshold * 2, mode: p.mode, threshold: p.threshold, fallback: p.fallback, plan: p, drawSeed: seed, seedCommitment: commitment, ...overrides })
}

async function buy(m: Member, raffleId: string, qty: number, expectStatus = 201) {
  await credit(db, m.userId, qty * 10)
  const res = await m.post('/v1/entries', { raffleId, qty, idempotencyKey: randomUUID() })
  expect(res.status, JSON.stringify(res.body)).toBe(expectStatus)
  return res
}

const closeNow = (id: string) => db.update(raffles).set({ deadline: new Date(Date.now() - 1000) }).where(eq(raffles.id, id))
const balanceOf = async (id: string) => (await db.select({ b: users.balanceCache }).from(users).where(eq(users.id, id)))[0]?.b ?? 0
const hashMod = (input: string, n: number) => Number(BigInt(`0x${createHash('sha256').update(input).digest('hex')}`) % BigInt(n))

describe('settings and what the guard works with', () => {
  it("starts from the owner's numbers; only a super admin changes them", async () => {
    const boss = await admin()
    const res = await http.get('/admin/v1/guard').set(boss)
    expect(res.status).toBe(200)
    const g = res.body as AdminGuard
    expect(g.settings).toEqual({
      marginPct: 30,
      deliveryNaira: 2_000,
      fee: { percent: 1.5, flatNaira: 100, flatWaivedUnderNaira: 2_500, capNaira: 2_000, extraNaira: 50 },
      freeFloorPct: 10,
      playerSharePct: 15,
      minRewardNaira: 100,
      sellOutDelayMinutes: 5,
    })
    expect(g.params).toMatchObject({ marginPct: 30, referralPct: 10, baseNairaPerRaff: 10, moveMaxPct: 15, maxBonusPct: 15 })

    const manager = await admin('raffle_manager')
    expect((await http.put('/admin/v1/guard').set(manager).send(g.settings)).status).toBe(403)
    const saved = await http.put('/admin/v1/guard').set(boss).send({ ...g.settings, marginPct: 35 })
    expect(saved.status, JSON.stringify(saved.body)).toBe(200)
    expect(saved.body.params.marginPct).toBe(35)
    const delayed = await http.put('/admin/v1/guard').set(boss).send({ ...g.settings, sellOutDelayMinutes: 45 })
    expect(delayed.status, JSON.stringify(delayed.body)).toBe(200)
    expect(delayed.body.params.sellOutDelayMinutes).toBe(45)
    expect((await http.put('/admin/v1/guard').set(boss).send({ ...g.settings, sellOutDelayMinutes: 0 })).status).toBe(400)
    expect((await http.put('/admin/v1/guard').set(boss).send(g.settings)).status).toBe(200)
  })
})

describe('publishing', () => {
  // The schema is shared with the other test files, whose players were only ever given Raffs by admins
  // (all "free"): a large paid history makes the measured free share realistic for these tests.
  beforeAll(async () => {
    const buyer = await member()
    await db.transaction((tx) => post(tx, { userId: buyer.userId, type: 'purchase', raffs: 1_000_000_000, note: 'test: paid history' }))
  })

  const body = (over: Record<string, unknown> = {}) => ({
    prizeName: 'Tecno Spark 30',
    model: '256GB',
    category: 'Phones',
    kind: 'phone',
    marketPriceNaira: 180_000,
    entryPriceRaffs: 50,
    entriesTarget: 100,
    deadline: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    prizes: [{ position: 1, prizeItem: 'Tecno Spark 30', prizeType: 'physical', costNaira: 150_000 }],
    mode: 'dated',
    fallback: 'airtime',
    deliveryNaira: 2_000,
    ...over,
  })

  it('refuses a raffle whose entries would not pay for it, and shows the numbers on the draft', async () => {
    const boss = await admin()
    const created = await http.post('/admin/v1/raffles').set(boss).send(body())
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const draft = created.body as AdminRaffle
    expect(draft.check?.problem).toMatch(/Put at least .* entries on sale/)
    expect(draft.check?.result.costNaira).toBe(152_000)
    const refused = await http.post(`/admin/v1/raffles/${draft.id}/open`).set(boss)
    expect(refused.status).toBe(400)
    expect((await db.select({ s: raffles.status }).from(raffles).where(eq(raffles.id, draft.id)))[0]?.s).toBe('draft')

    // No cost on a physical prize: the guard cannot work
    const noCost = await http.post('/admin/v1/raffles').set(boss).send(body({ prizes: [{ position: 1, prizeItem: 'Tecno Spark 30', prizeType: 'physical' }] }))
    expect((noCost.body as AdminRaffle).check?.problem).toMatch(/costs to buy/)
  })

  it('opens at the target, locks the plan and caps each player at 15%', async () => {
    const boss = await admin()
    const params = ((await http.get('/admin/v1/guard').set(boss)).body as AdminGuard).params
    const prizes = [{ prizeType: 'physical' as const, raffsValue: 0, costNaira: 150_000 }]
    const target = evaluateGuard(params, { entryPriceRaffs: 50, deliveryNaira: 2_000, prizes }).targetEntries as number
    const created = await http.post('/admin/v1/raffles').set(boss).send(body({ entriesTarget: target + 100 }))
    // One short of the target is refused
    const low = await http.put(`/admin/v1/raffles/${created.body.id}`).set(boss).send(body({ entriesTarget: target + 100, threshold: target - 1 }))
    expect(low.status).toBe(200)
    expect((await http.post(`/admin/v1/raffles/${created.body.id}/open`).set(boss)).status).toBe(400)
    await http.put(`/admin/v1/raffles/${created.body.id}`).set(boss).send(body({ entriesTarget: target + 100, threshold: null }))
    const opened = await http.post(`/admin/v1/raffles/${created.body.id}/open`).set(boss)
    expect(opened.status, JSON.stringify(opened.body)).toBe(200)
    const r = opened.body as AdminRaffle
    expect(r.plan).toMatchObject({ mode: 'dated', fallback: 'airtime', threshold: target, targetEntries: target, marginPct: params.marginPct, maxPerPlayer: maxEntriesPerPlayer(target, 15) })
    expect(r.threshold).toBe(target)
    expect((r.plan as RafflePlan).threshold * (r.plan as RafflePlan).netPerEntryNaira).toBeGreaterThanOrEqual(152_000 * (1 + params.marginPct / 100))

    // Players see the rules
    const player = await member()
    const seen = (await player.get(`/v1/raffles/${r.id}`)).body as Raffle
    expect(seen.guard).toEqual({ mode: 'dated', threshold: target, fallback: 'airtime', maxPerPlayer: maxEntriesPerPlayer(target, 15), sellOutDelayMinutes: 5, drawsAnyway: false })

    // A live guarded raffle: the price cannot drop, the prizes cannot outgrow the plan
    const cheaper = await http.put(`/admin/v1/raffles/${r.id}`).set(boss).send(body({ entriesTarget: target + 100, entryPriceRaffs: 40 }))
    expect(cheaper.status).toBe(400)
    const dearer = await http.put(`/admin/v1/raffles/${r.id}`).set(boss).send(body({ entriesTarget: target + 100, prizes: [{ position: 1, prizeItem: 'Tecno Spark 30', prizeType: 'physical', costNaira: 400_000 }] }))
    expect(dearer.status).toBe(400)
    expect(dearer.body.error.message).toMatch(/cover/)
  })
})

describe('entries', () => {
  it('stops one player at the raffle cap', async () => {
    const raffle = await guardedRaffle(plan(40, 'refund', 'dated', 6))
    const ada = await member()
    await buy(ada, raffle.id, 6)
    const more = await buy(ada, raffle.id, 1, 400)
    expect(more.body.error.message).toMatch(/at most 6 entries/)
  })

  it('a sell-out raffle draws 5 minutes after its last entry, with the prizes', async () => {
    const raffle = await guardedRaffle(plan(6, 'refund', 'sell_out'))
    const [ada, bayo] = [await member(), await member()]
    await buy(ada, raffle.id, 3)
    const before = (await db.select({ d: raffles.deadline }).from(raffles).where(eq(raffles.id, raffle.id)))[0]?.d
    expect(before?.getTime()).toBe(raffle.deadline.getTime())
    await buy(bayo, raffle.id, 3)
    const after = (await db.select({ d: raffles.deadline }).from(raffles).where(eq(raffles.id, raffle.id)))[0]?.d as Date
    expect(after.getTime() - Date.now()).toBeGreaterThan(4 * 60_000)
    expect(after.getTime() - Date.now()).toBeLessThanOrEqual(5 * 60_000)
    await closeNow(raffle.id)
    expect(await settleRaffle(ctx, raffle.id)).toBe('drawn')
    const [row] = await db.select().from(raffles).where(eq(raffles.id, raffle.id))
    expect(row?.outcome).toEqual({ type: 'prizes', sold: 6 })
  })

  it('waits as long as the raffle\'s own sell-out delay says', async () => {
    const raffle = await guardedRaffle({ ...plan(4, 'refund', 'sell_out'), sellOutDelayMinutes: 30 })
    const ada = await member()
    await buy(ada, raffle.id, 4)
    const after = (await db.select({ d: raffles.deadline }).from(raffles).where(eq(raffles.id, raffle.id)))[0]?.d as Date
    expect(after.getTime() - Date.now()).toBeGreaterThan(29 * 60_000)
    expect(after.getTime() - Date.now()).toBeLessThanOrEqual(30 * 60_000)
    const list = (await ada.get('/v1/raffles')).body as Raffle[]
    expect(list.find((x) => x.id === raffle.id)?.guard?.sellOutDelayMinutes).toBe(30)
  })
})

describe('below the threshold at the deadline', () => {
  it('refunds everyone when the plan says refund', async () => {
    const raffle = await guardedRaffle(plan(50, 'refund'))
    const ada = await member()
    await buy(ada, raffle.id, 10)
    const before = await balanceOf(ada.userId)
    await closeNow(raffle.id)
    expect(await settleRaffle(ctx, raffle.id)).toBe('cancelled')
    expect(await balanceOf(ada.userId)).toBe(before + 100)
  })

  it('runs a consolation draw of airtime: at most 3 different players, inside the pool, from the seed', async () => {
    const p = plan(100)
    const raffle = await guardedRaffle(p)
    const players = [await member(), await member(), await member(), await member()]
    for (const [i, m] of players.entries()) await buy(m, raffle.id, 5 + i * 5) // 5, 10, 15, 20 = 50 sold
    const sold = 50
    await closeNow(raffle.id)
    expect(await settleRaffle(ctx, raffle.id)).toBe('drawn')

    const [row] = await db.select().from(raffles).where(eq(raffles.id, raffle.id))
    const pool = consolationPool(p, sold)
    expect(pool).toBe(Math.floor((sold * 100) / 1.3))
    const shapes = eligibleShapes(pool, 4, 100)
    const shape = shapes[hashMod(`${row!.drawSeed}:${raffle.id}:${sold}:shape`, shapes.length)]
    expect(row?.status).toBe('drawn')
    expect(row?.outcome).toMatchObject({ type: 'consolation', sold, threshold: 100, shape, poolNaira: pool, kind: 'airtime' })

    const rewards = await db.select().from(consolationRewards).where(eq(consolationRewards.raffleId, raffle.id)).orderBy(consolationRewards.position)
    expect(rewards).toHaveLength(shape as number)
    expect(new Set(rewards.map((r) => r.userId)).size).toBe(rewards.length)
    expect(rewards.reduce((s, r) => s + r.amountNaira, 0)).toBeLessThanOrEqual(pool)
    for (const r of rewards) {
      expect(r.status).toBe('pending')
      expect(r.phone).toMatch(/^\+?234|^0/)
      expect(r.amountNaira % 50).toBe(0)
    }
    // The first place's ticket follows the published method
    expect(rewards[0]?.ticket).toBe(hashMod(`${row!.drawSeed}:${raffle.id}:${sold}:c1:0`, sold) + 1)

    // No Raffs moved for airtime, and the prizes were not drawn
    const credits = await db.select().from(ledger).where(eq(ledger.referenceType, 'consolation_reward'))
    expect(credits.filter((c) => rewards.some((r) => r.id === c.referenceId))).toHaveLength(0)

    // Players see the consolation winners
    const seen = (await players[0]!.get(`/v1/raffles/${raffle.id}`)).body as Raffle
    expect(seen.outcome).toBe('consolation')
    expect(seen.winners.map((w) => w.ticket)).toEqual(rewards.map((r) => r.ticket))
    expect(seen.winners[0]?.prizeItem).toMatch(/^₦[\d,]+ airtime$/)

    // Each winner was told
    const won = await db.select().from(notifications).where(and(eq(notifications.kind, 'raffle_won'), eq(notifications.channel, 'telegram'), sql`${notifications.dedupeKey} like ${`won:${raffle.id}:c%`}`))
    expect(won).toHaveLength(rewards.length)

    // Finance counts the rewards as the prize cost
    const boss = await admin()
    const fin = (await http.get('/admin/v1/finance').set(boss)).body as { raffles: { id: string; prizeCostNaira: number }[] }
    expect(fin.raffles.find((x) => x.id === raffle.id)?.prizeCostNaira).toBe(rewards.reduce((s, r) => s + r.amountNaira, 0))

    // An admin sends it by hand, then marks it sent; the winner is told
    const pending = (await http.get('/admin/v1/rewards/pending').set(boss)).body as AdminReward[]
    const mine = pending.find((x) => x.id === rewards[0]!.id)
    expect(mine).toMatchObject({ raffleId: raffle.id, kind: 'airtime', status: 'pending' })
    const viewer = await admin('raffle_manager')
    const sent = await http.post(`/admin/v1/rewards/${rewards[0]!.id}/sent`).set(viewer).send({ network: 'MTN', reference: 'VTU-12345' })
    expect(sent.status, JSON.stringify(sent.body)).toBe(200)
    expect(sent.body).toMatchObject({ status: 'sent', network: 'MTN', sentReference: 'VTU-12345' })
    expect((await http.post(`/admin/v1/rewards/${rewards[0]!.id}/sent`).set(boss).send({ network: 'MTN', reference: 'again' })).status).toBe(400)
    const told = await db.select().from(notifications).where(eq(notifications.dedupeKey, `reward_sent:${rewards[0]!.id}`))
    // Once per channel that reaches the player (spec 3.3): one Telegram message among them
    expect(told.filter((n) => n.channel === 'telegram')).toHaveLength(1)
  })

  it('pays Raffs straight into wallets when the plan says Raffs', async () => {
    const raffle = await guardedRaffle(plan(100, 'raffs'))
    const players = [await member(), await member(), await member()]
    for (const m of players) await buy(m, raffle.id, 10)
    const before = await Promise.all(players.map((m) => balanceOf(m.userId)))
    await closeNow(raffle.id)
    expect(await settleRaffle(ctx, raffle.id)).toBe('drawn')
    const rewards = await db.select().from(consolationRewards).where(eq(consolationRewards.raffleId, raffle.id))
    expect(rewards.length).toBeGreaterThanOrEqual(1)
    for (const r of rewards) {
      expect(r.status).toBe('credited')
      expect(r.raffs).toBeGreaterThan(0)
      const i = players.findIndex((m) => m.userId === r.userId)
      expect(await balanceOf(r.userId as string)).toBe((before[i] as number) + r.raffs)
    }
    const pool = consolationPool(plan(100), 30)
    expect(rewards.reduce((s, r) => s + r.raffs * 10, 0)).toBeLessThanOrEqual(pool)
  })

  it('refunds when there are fewer than 5 entries, whatever the plan', async () => {
    const raffle = await guardedRaffle(plan(100, 'airtime'))
    const ada = await member()
    await buy(ada, raffle.id, 4)
    await closeNow(raffle.id)
    expect(await settleRaffle(ctx, raffle.id)).toBe('cancelled')
    expect(await db.select().from(consolationRewards).where(eq(consolationRewards.raffleId, raffle.id))).toHaveLength(0)
    const [e] = await db.select({ n: sql<number>`count(*)::int` }).from(entries).where(eq(entries.raffleId, raffle.id))
    expect(e?.n).toBe(1)
  })
})
