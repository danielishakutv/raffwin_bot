/**
 * Entry rules (11 Dec): reusable conditions to enter a raffle, made once and
 * ticked on any raffle; checked at entry, for alerts and in the editor count.
 */
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { meetsRule, unmetRules, unmetText, type EntryRule, type PlayerStats, type Profile, type Raffle } from '@raffwin/shared'
import type { AdminEntryRule } from '@raffwin/shared/admin-types'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminUsers, raffles } from '../src/db/schema'
import { playerStats, rulesByIds } from '../src/services/entry-rules'
import { mayEnterSql } from '../src/services/tags'
import { createRaffle, credit, member as open } from './fixtures'
import { contactProof, initData, nigerianPhone, telegramId, testApp } from './helpers'

const { http, db, ctx } = testApp()

async function member(withPhone = true) {
  const m = await open(http)
  if (withPhone) expect((await m.put('/v1/phone', { contactProof: contactProof(m.telegramId, nigerianPhone().slice(1)) })).status).toBe(200)
  return m
}
type Member = Awaited<ReturnType<typeof member>>

async function admin(role: 'super_admin' | 'raffle_manager' | 'viewer' = 'super_admin') {
  const tg = telegramId()
  const [a] = await db
    .insert(adminUsers)
    .values({ name: 'Rule Admin', username: `rule_${tg}`, telegramUsername: `rule${tg}`, telegramId: tg, role, passwordHash: await hashPassword('x'.repeat(16)) })
    .returning({ id: adminUsers.id })
  const ticket = await issueTicket(ctx, a!.id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { authorization: `Bearer ${res.body.token as string}` }
}

async function rule(a: { authorization: string }, body: Record<string, unknown>) {
  const res = await http.post('/admin/v1/entry-rules').set(a).send({ name: `Rule ${randomUUID().slice(0, 6)}`, ...body })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return res.body as AdminEntryRule
}

async function enter(m: Member, raffleId: string, qty = 1) {
  await credit(db, m.userId, qty * 10)
  return m.post('/v1/entries', { raffleId, qty, idempotencyKey: randomUUID() })
}

const stats = (over: Partial<PlayerStats> = {}): PlayerStats => ({ raffles: 0, drawnRaffles: 0, balance: 0, bought: 0, accountDays: 0, referrals: 0, phoneVerified: false, kycComplete: false, wins: 0, ...over })

describe('entry rules', () => {
  it('judges all and any, and tells players what is missing with where they stand', () => {
    const regulars: EntryRule = { id: 'a', name: 'Regulars', match: 'all', conditions: [{ kind: 'drawn_raffles_min', value: 3 }, { kind: 'balance_min', value: 500 }] }
    expect(meetsRule(regulars, stats({ drawnRaffles: 3, balance: 500 }))).toBe(true)
    expect(meetsRule(regulars, stats({ drawnRaffles: 3, balance: 499 }))).toBe(false)
    expect(unmetText([regulars], stats({ drawnRaffles: 1, balance: 600 }))).toBe('To enter this raffle: Take part in at least 3 raffle draws (you have 1).')
    const either: EntryRule = { id: 'b', name: 'Either', match: 'any', conditions: [{ kind: 'kyc_complete', value: 0 }, { kind: 'referrals_min', value: 2 }] }
    expect(meetsRule(either, stats({ referrals: 2 }))).toBe(true)
    expect(unmetText([either], stats())).toMatch(/one of: Complete your verification in Profile; or Invite at least 2 friends who join \(you have 0\)/)
    expect(unmetRules([regulars, either], stats({ drawnRaffles: 5, balance: 900, kycComplete: true }))).toEqual([])
  })

  it('lets raffle managers make rules, refuses muddled ones, and counts the raffles using each', async () => {
    const manager = await admin('raffle_manager')
    const viewer = await admin('viewer')
    expect((await http.post('/admin/v1/entry-rules').set(viewer).send({ name: 'Nope', conditions: [{ kind: 'phone_verified' }] })).status).toBe(403)
    expect((await http.post('/admin/v1/entry-rules').set(manager).send({ name: 'Empty', conditions: [] })).status).toBe(400)
    expect((await http.post('/admin/v1/entry-rules').set(manager).send({ name: 'Twice', conditions: [{ kind: 'balance_min', value: 5 }, { kind: 'balance_min', value: 9 }] })).status).toBe(400)
    expect((await http.post('/admin/v1/entry-rules').set(manager).send({ name: 'Zero', conditions: [{ kind: 'balance_min', value: 0 }] })).status).toBe(400)
    const made = await rule(manager, { name: 'Phone holders', conditions: [{ kind: 'phone_verified' }] })
    expect((await http.post('/admin/v1/entry-rules').set(manager).send({ name: 'PHONE HOLDERS', conditions: [{ kind: 'phone_verified' }] })).status).toBe(400)
    await createRaffle(db, { audience: { include: [], exclude: [], rules: [made.id], winRules: [] } })
    const list = (await http.get('/admin/v1/entry-rules').set(manager)).body as AdminEntryRule[]
    expect(list.find((r) => r.id === made.id)?.raffles).toBe(1)

    // A raffle naming a rule that does not exist is refused
    const res = await http.post('/admin/v1/raffles').set(manager).send({
      prizeName: 'Ghost rule',
      category: 'Phones',
      kind: 'phone',
      marketPriceNaira: 1000,
      entryPriceRaffs: 10,
      entriesTarget: 100,
      deadline: new Date(Date.now() + 86_400_000).toISOString(),
      prizes: [{ position: 1, prizeItem: 'Phone', prizeType: 'physical', costNaira: 1000 }],
      audience: { include: [], exclude: [], rules: [randomUUID()], winRules: [] },
    })
    expect(res.status).toBe(400)
  })

  it('only a super admin changes the conditions of a rule an open raffle uses', async () => {
    const manager = await admin('raffle_manager')
    const boss = await admin()
    const used = await rule(manager, { name: `Holders ${randomUUID().slice(0, 4)}`, conditions: [{ kind: 'balance_min', value: 50 }] })
    const r = await createRaffle(db, { audience: { include: [], exclude: [], rules: [used.id], winRules: [] } })
    expect((await db.select({ s: raffles.status }).from(raffles).where(eq(raffles.id, r.id)))[0]?.s).toBe('open')
    const looser = { name: used.name, match: 'all', conditions: [{ kind: 'balance_min', value: 1 }] }

    const refused = await http.put(`/admin/v1/entry-rules/${used.id}`).set(manager).send(looser)
    expect(refused.status).toBe(403)
    expect(refused.body.error.message).toMatch(/super admin/)
    // A rename changes nobody's chances
    expect((await http.put(`/admin/v1/entry-rules/${used.id}`).set(manager).send({ ...looser, name: `${used.name} v2`, conditions: used.conditions })).status).toBe(200)
    expect((await http.put(`/admin/v1/entry-rules/${used.id}`).set(boss).send(looser)).status).toBe(200)

    // An unused rule is the manager's to change
    const spare = await rule(manager, { name: `Spare ${randomUUID().slice(0, 4)}`, conditions: [{ kind: 'balance_min', value: 50 }] })
    expect((await http.put(`/admin/v1/entry-rules/${spare.id}`).set(manager).send({ name: spare.name, match: 'all', conditions: [{ kind: 'balance_min', value: 5 }] })).status).toBe(200)
  })

  it('keeps out players who have not taken part in a draw, and lets them in once they have', async () => {
    const a = await admin()
    const veterans = await rule(a, { name: `Veterans ${randomUUID().slice(0, 4)}`, conditions: [{ kind: 'drawn_raffles_min', value: 1 }, { kind: 'balance_min', value: 25 }] })
    const r = await createRaffle(db, { entryPriceRaffs: 10, audience: { include: [], exclude: [], rules: [veterans.id], winRules: [] } })
    const ada = await member()

    // Players see the rule in full
    const seen = ((await ada.get('/v1/raffles')).body as Raffle[]).find((x) => x.id === r.id)
    expect(seen?.audience.rules.map((x) => x.name)).toEqual([veterans.name])

    const refused = await enter(ada, r.id)
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('NOT_ELIGIBLE')
    expect(refused.body.error.message).toContain('Take part in at least 1 raffle draw (you have 0)')

    // Ada enters another raffle, which is then drawn; she tops up to 25 Raffs
    const past = await createRaffle(db, { entryPriceRaffs: 10 })
    expect((await enter(ada, past.id)).status).toBe(201)
    await db.update(raffles).set({ status: 'drawn', drawnAt: new Date() }).where(eq(raffles.id, past.id))
    await credit(db, ada.userId, 15)
    const profile = (await ada.get('/v1/profile')).body as Profile
    expect(profile.stats).toMatchObject({ raffles: 1, drawnRaffles: 1, phoneVerified: true, wins: 0 })
    expect((await enter(ada, r.id)).status).toBe(201)
  })

  it('first-timer raffles: a second ticket in the same raffle is fine, another raffle first is not', async () => {
    const a = await admin()
    const fresh = await rule(a, { name: `First timers ${randomUUID().slice(0, 4)}`, conditions: [{ kind: 'raffles_max', value: 0 }] })
    const r = await createRaffle(db, { entryPriceRaffs: 10, audience: { include: [], exclude: [], rules: [fresh.id], winRules: [] } })
    const [bayo, chi] = [await member(), await member()]
    expect((await enter(bayo, r.id)).status).toBe(201)
    expect((await enter(bayo, r.id)).status).toBe(201)
    const other = await createRaffle(db, { entryPriceRaffs: 10 })
    expect((await enter(chi, other.id)).status).toBe(201)
    const late = await enter(chi, r.id)
    expect(late.status).toBe(403)
    expect(late.body.error.message).toMatch(/first raffle/)
  })

  it('matches the SQL check to the app check (alerts and the editor count)', async () => {
    const a = await admin()
    const r1 = await rule(a, { name: `Phone and cash ${randomUUID().slice(0, 4)}`, match: 'all', conditions: [{ kind: 'phone_verified' }, { kind: 'balance_min', value: 40 }] })
    const r2 = await rule(a, { name: `New or referrer ${randomUUID().slice(0, 4)}`, match: 'any', conditions: [{ kind: 'raffles_max', value: 0 }, { kind: 'referrals_min', value: 3 }] })
    const raffle = await createRaffle(db, { entryPriceRaffs: 10, audience: { include: [], exclude: [], rules: [r1.id, r2.id], winRules: [] } })
    const players = [await member(), await member(false), await member(), await member()]
    await credit(db, players[0]!.userId, 50)
    await credit(db, players[1]!.userId, 50)
    await credit(db, players[2]!.userId, 30)
    await credit(db, players[3]!.userId, 60)
    const elsewhere = await createRaffle(db, { entryPriceRaffs: 10 })
    expect((await players[3]!.post('/v1/entries', { raffleId: elsewhere.id, qty: 1, idempotencyKey: randomUUID() })).status).toBe(201)

    const rules = await rulesByIds(db, [r1.id, r2.id])
    const audience = sql`${JSON.stringify({ include: [], exclude: [], rules: [r1.id, r2.id], winRules: [] })}::jsonb`
    for (const p of players) {
      const app = unmetRules(rules, await playerStats(db, p.userId, raffle.id)).length === 0
      const row = (await db.execute(sql`select ${mayEnterSql(sql`${p.userId}::uuid`, audience, sql`${raffle.id}`)} as ok`)).rows[0] as { ok: boolean }
      expect(row.ok, `player ${p.userId}`).toBe(app)
    }
    // Only the first: phone, 50 Raffs, no raffles yet (2nd has no phone, 3rd too few Raffs, 4th entered another raffle)
    expect(await Promise.all(players.map(async (p) => unmetRules(rules, await playerStats(db, p.userId, raffle.id)).length === 0))).toEqual([true, false, false, false])

    const count = await http.post('/admin/v1/tags/audience-count').set(a).send({ rules: [r1.id, r2.id] })
    expect(count.status).toBe(200)
    expect(count.body.players).toBeLessThan(count.body.total)
  })
})
