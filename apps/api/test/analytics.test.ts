/**
 * Analytics (12 Dec): visits and in-app actions are recorded, capped and
 * validated; the admin Analytics report runs and adds up.
 */
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { EVENTS_PER_DAY_CAP } from '@raffwin/shared'
import type { AdminAnalytics } from '@raffwin/shared/admin-types'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminUsers, playerDays, playerEvents, users } from '../src/db/schema'
import { post } from '../src/services/ledger'
import { createRaffle, credit, member } from './fixtures'
import { contactProof, initData, nigerianPhone, telegramId, testApp } from './helpers'

const { http, db, ctx } = testApp()

async function admin(role: 'super_admin' | 'viewer' | 'finance' = 'super_admin') {
  const tg = telegramId()
  const [a] = await db
    .insert(adminUsers)
    .values({ name: 'Stats Admin', username: `stats_${tg}`, telegramUsername: `stats${tg}`, telegramId: tg, role, passwordHash: await hashPassword('x'.repeat(16)) })
    .returning({ id: adminUsers.id })
  const ticket = await issueTicket(ctx, a!.id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { authorization: `Bearer ${res.body.token as string}` }
}

const opens = (userId: string) => db.select().from(playerEvents).where(and(eq(playerEvents.userId, userId), eq(playerEvents.kind, 'open')))

describe('analytics recording', () => {
  it('counts a visit when the app opens, and a new one only after 30 quiet minutes', async () => {
    const m = await member(http)
    const [day] = await db.select().from(playerDays).where(eq(playerDays.userId, m.userId))
    expect(day).toMatchObject({ visits: 1 })
    expect(await opens(m.userId)).toHaveLength(1)

    // Opening again straight away is the same visit
    expect((await http.post('/v1/auth/telegram').send({ initData: initData({ id: m.telegramId, first_name: 'Ada' }) })).status).toBe(200)
    expect(await opens(m.userId)).toHaveLength(1)

    // After 40 minutes away it is a new visit
    await db.update(users).set({ lastSeenAt: new Date(Date.now() - 40 * 60_000) }).where(eq(users.id, m.userId))
    expect((await http.post('/v1/auth/telegram').send({ initData: initData({ id: m.telegramId, first_name: 'Ada' }) })).status).toBe(200)
    expect(await opens(m.userId)).toHaveLength(2)
    const [after] = await db.select().from(playerDays).where(eq(playerDays.userId, m.userId))
    expect(after?.visits).toBe(2)
  })

  it('takes only known actions from the app, never "open", and caps them per day', async () => {
    const m = await member(http)
    const raffleId = randomUUID()
    const ok = await m.post('/v1/events', {
      events: [
        { kind: 'screen', source: 'home' },
        { kind: 'raffle_view', refId: raffleId, source: 'deck' },
        { kind: 'whatsapp_click', source: 'banner' },
      ],
    })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.body).toEqual({ kept: 3, dropped: 0 })
    expect((await m.post('/v1/events', { events: [{ kind: 'open' }] })).status).toBe(400)
    expect((await m.post('/v1/events', { events: [{ kind: 'screen', source: 'Home Page!' }] })).status).toBe(400)
    expect((await m.post('/v1/events', { events: Array.from({ length: 26 }, () => ({ kind: 'screen', source: 'home' })) })).status).toBe(400)

    // Near the cap, only what fits is kept
    await db.update(playerDays).set({ events: EVENTS_PER_DAY_CAP - 1 }).where(eq(playerDays.userId, m.userId))
    const capped = await m.post('/v1/events', { events: [{ kind: 'screen', source: 'wallet' }, { kind: 'screen', source: 'wallet' }, { kind: 'screen', source: 'wallet' }] })
    expect(capped.body).toEqual({ kept: 1, dropped: 2 })
    const views = await db.select().from(playerEvents).where(and(eq(playerEvents.userId, m.userId), eq(playerEvents.kind, 'raffle_view')))
    expect(views[0]?.refId).toBe(raffleId)
  })
})

describe('analytics report', () => {
  it('is for super admins, finance and raffle managers, and only for 7, 30 or 90 days', async () => {
    const viewer = await admin('viewer')
    expect((await http.get('/admin/v1/analytics').set(viewer)).status).toBe(403)
    const fin = await admin('finance')
    expect((await http.get('/admin/v1/analytics?days=30').set(fin)).status).toBe(200)
    expect((await http.get('/admin/v1/analytics?days=5').set(fin)).status).toBe(400)
  })

  it('adds up players, top-ups, entries, raffle views and segments', async () => {
    const boss = await admin()
    const before = (await http.get('/admin/v1/analytics?days=7').set(boss)).body as AdminAnalytics

    const [ada, bayo] = [await member(http), await member(http)]
    await ada.put('/v1/phone', { contactProof: contactProof(ada.telegramId, nigerianPhone().slice(1)) })
    await db.transaction((tx) => post(tx, { userId: ada.userId, type: 'voucher', raffs: 200, note: 'test voucher' }))
    const r = await createRaffle(db, { entryPriceRaffs: 10 })
    expect((await ada.post('/v1/entries', { raffleId: r.id, qty: 2, idempotencyKey: randomUUID() })).status).toBe(201)
    expect((await ada.post('/v1/events', { events: [{ kind: 'raffle_view', refId: r.id }, { kind: 'enter_open', refId: r.id }, { kind: 'screen', source: 'raffles' }] })).body).toEqual({ kept: 3, dropped: 0 })
    expect((await bayo.post('/v1/events', { events: [{ kind: 'raffle_view', refId: r.id }] })).body).toEqual({ kept: 1, dropped: 0 })
    await credit(db, bayo.userId, 80)

    const res = await http.get('/admin/v1/analytics?days=7').set(boss)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const a = res.body as AdminAnalytics
    // On failure, say exactly what differed (other test files share this database)
    const diag = JSON.stringify({
      pulse: [before.pulse, a.pulse],
      money: [before.money.voucherRaffs, a.money.voucherRaffs, before.money.spentRaffs, a.money.spentRaffs],
      today: [before.daily.at(-1), a.daily.at(-1)],
      raffles: a.raffles.map((x) => [x.id === r.id ? 'THIS' : x.id.slice(0, 8), x.openedAt, x.viewers, x.entrants]),
      segments: [before.segments.map((x) => [x.key, x.count]), a.segments.map((x) => [x.key, x.count])],
    })
    expect(a.period.days, diag).toBe(7)
    expect(a.daily, diag).toHaveLength(7)
    expect(a.pulse.newInPeriod - before.pulse.newInPeriod, diag).toBe(2)
    expect(a.pulse.activeToday, diag).toBeGreaterThanOrEqual(2)
    expect(a.money.voucherRaffs - before.money.voucherRaffs, diag).toBe(200)
    expect(a.money.spentRaffs - before.money.spentRaffs, diag).toBe(20)
    expect(a.daily.at(-1)!.tickets - before.daily.at(-1)!.tickets, diag).toBe(2)
    expect(a.funnel.map((f) => f.key)).toEqual(['opened', 'signed_up', 'phone', 'entered', 'entered_twice', 'topped_up', 'kyc'])

    const raffle = a.raffles.find((x) => x.id === r.id)
    expect(raffle, diag).toMatchObject({ viewers: 2, enterOpens: 1, entrants: 1, tickets: 2, raffsRaised: 20 })
    expect(a.screens.find((s) => s.screen === 'raffles')?.views).toBeGreaterThanOrEqual(1)
    expect(a.hours.entries.flat().reduce((x, y) => x + y, 0)).toBeGreaterThanOrEqual(1)
    expect(a.tracking.since).not.toBeNull()

    // Lists hold only the top 20 by spend, so compare group sizes (test files run one at a time)
    const grew = (key: string) => a.segments.find((s) => s.key === key)!.count - before.segments.find((s) => s.key === key)!.count
    expect(grew('new'), diag).toBe(2)
    expect(grew('never_entered'), diag).toBe(1)
    expect(grew('top_spenders'), diag).toBe(1)
    for (const s of a.segments) expect(s.players.length, diag).toBeLessThanOrEqual(20)
    expect(a.segments.map((s) => s.key)).toEqual(['new', 'regulars', 'at_risk', 'dormant', 'idle_balance', 'never_entered', 'top_spenders'])

    // Retention cohorts and heatmaps have the right shape
    expect(a.hours.visits, diag).toHaveLength(7)
    expect(a.hours.visits[0], diag).toHaveLength(24)
    for (const c of a.retention) expect(c.weeks, diag).toHaveLength(6)
    const n = await db.execute(sql`select count(*)::int as n from player_events where user_id = ${bayo.userId}`)
    expect((n.rows[0] as { n: number }).n, diag).toBeGreaterThanOrEqual(2)
  })
})
