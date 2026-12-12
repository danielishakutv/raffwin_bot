/**
 * Winner rules (owner, 11 Dec): conditions a ticket's owner must meet at the
 * draw to win with it. A ticket whose owner falls short is passed over for the
 * next one in the seed's order; with nobody eligible the raffle is refunded.
 * Kept apart from entry rules: each list only takes its own kind.
 */
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import type { Raffle } from '@raffwin/shared'
import type { AdminEntryRule } from '@raffwin/shared/admin-types'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminUsers, auditLog, ledger, rafflePrizes, raffles, users } from '../src/db/schema'
import { newDrawSeed, pickWinners, pickWinningTickets, settleRaffle } from '../src/services/draw'
import { createRaffle, credit, member as open } from './fixtures'
import { contactProof, initData, nigerianPhone, telegramId, testApp } from './helpers'

const { http, db, ctx } = testApp()

async function member() {
  const m = await open(http)
  expect((await m.put('/v1/phone', { contactProof: contactProof(m.telegramId, nigerianPhone().slice(1)) })).status).toBe(200)
  return m
}

async function admin(role: 'super_admin' | 'raffle_manager' = 'super_admin') {
  const tg = telegramId()
  const [a] = await db
    .insert(adminUsers)
    .values({ name: 'Win Admin', username: `win_${tg}`, telegramUsername: `win${tg}`, telegramId: tg, role, passwordHash: await hashPassword('x'.repeat(16)) })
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

const kycDone = (userId: string) => db.update(users).set({ kycCompletedAt: new Date() }).where(eq(users.id, userId))
const closeNow = (id: string) => db.update(raffles).set({ deadline: new Date(Date.now() - 1000) }).where(eq(raffles.id, id))

async function buyOne(m: Awaited<ReturnType<typeof member>>, raffleId: string) {
  await credit(db, m.userId, 10)
  const res = await m.post('/v1/entries', { raffleId, qty: 1, idempotencyKey: randomUUID() })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
}

describe('winner rules', () => {
  it('passes over tickets that may not win, in the seed order, and leaves places past the last one unawarded', () => {
    const { seed } = newDrawSeed()
    const id = randomUUID()
    // With nothing passed over it is the published draw
    expect(pickWinners(seed, id, 9, 3).tickets).toEqual(pickWinningTickets(seed, id, 9, 3))
    const even = (t: number) => t % 2 === 0
    const a = pickWinners(seed, id, 9, 3, even, 4)
    expect(a).toEqual(pickWinners(seed, id, 9, 3, even, 4))
    expect(a.tickets).toHaveLength(3)
    expect(a.tickets.every(even)).toBe(true)
    expect(a.passed.every((t) => !even(t))).toBe(true)
    expect(new Set(a.passed).size).toBe(a.passed.length)
    // Only 2 tickets may win: 2 places awarded
    const only = (t: number) => t === 3 || t === 7
    expect(pickWinners(seed, id, 9, 3, only, 2).tickets.sort()).toEqual([3, 7])
  })

  it('only verified players win; the rest are passed over, and the third place goes unawarded', async () => {
    const boss = await admin()
    const verified = await rule(boss, { name: `Verified ${randomUUID().slice(0, 4)}`, purpose: 'win', conditions: [{ kind: 'kyc_complete' }] })
    expect(verified.purpose).toBe('win')
    const { seed, commitment } = newDrawSeed()
    const r = await createRaffle(db, { entryPriceRaffs: 10, drawSeed: seed, seedCommitment: commitment, audience: { include: [], exclude: [], rules: [], winRules: [verified.id] } })
    const players = await Promise.all([1, 2, 3, 4, 5, 6].map(() => member()))
    for (const p of players) await buyOne(p, r.id)
    // Players see the winner rule before the draw, and may still enter without meeting it
    const seen = ((await players[0]!.get('/v1/raffles')).body as Raffle[]).find((x) => x.id === r.id)
    expect(seen?.audience.winRules.map((x) => x.name)).toEqual([verified.name])
    expect(seen?.audience.rules).toEqual([])

    // Tickets 1..6 in buying order; only the owners of tickets 2 and 5 finish KYC
    await kycDone(players[1]!.userId)
    await kycDone(players[4]!.userId)
    await closeNow(r.id)
    expect(await settleRaffle(ctx, r.id)).toBe('drawn')

    const prizes = await db.select().from(rafflePrizes).where(eq(rafflePrizes.raffleId, r.id)).orderBy(rafflePrizes.position)
    const expected = pickWinners(seed, r.id, 6, 3, (t) => t === 2 || t === 5, 2)
    expect(prizes.map((p) => p.winnerTicket)).toEqual([...expected.tickets, null])
    expect(prizes.map((p) => p.winnerUserId)).toEqual([...expected.tickets.map((t) => players[t - 1]!.userId), null])
    const [row] = await db.select().from(raffles).where(eq(raffles.id, r.id))
    // The outcome is stored only when there is something to record: here, tickets passed over.
    // When the seed happens to reach tickets 2 and 5 first, nobody is passed over.
    if (expected.passed.length) expect(row?.outcome).toMatchObject({ type: 'prizes', passed: expected.passed })
    else expect(row?.outcome ?? null).toBeNull()

    // Players can follow it: winners, the unawarded place, and the passed-over tickets
    const after = (await players[0]!.get(`/v1/raffles/${r.id}`)).body as Raffle
    expect(after.winners.map((w) => w.ticket)).toEqual([...expected.tickets, null])
    expect(after.winners[2]?.name).toBe('Not won')
    expect(after.passedTickets).toEqual(expected.passed)
  })

  it('refunds everyone when nobody who entered meets the winner rules', async () => {
    const boss = await admin()
    const verified = await rule(boss, { purpose: 'win', conditions: [{ kind: 'kyc_complete' }] })
    const { seed, commitment } = newDrawSeed()
    const r = await createRaffle(db, { entryPriceRaffs: 10, drawSeed: seed, seedCommitment: commitment, audience: { include: [], exclude: [], rules: [], winRules: [verified.id] } })
    const players = await Promise.all([1, 2, 3, 4, 5].map(() => member()))
    for (const p of players) await buyOne(p, r.id)
    await closeNow(r.id)
    expect(await settleRaffle(ctx, r.id)).toBe('cancelled')
    const [row] = await db.select().from(raffles).where(eq(raffles.id, r.id))
    expect(row?.status).toBe('cancelled')
    const refunds = await db.select().from(ledger).where(and(eq(ledger.type, 'refund'), sql`${ledger.referenceId} in (select id from entries where raffle_id = ${r.id})`))
    expect(refunds).toHaveLength(5)
    expect(refunds[0]?.note).toContain('winner conditions')
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.targetId, r.id), eq(auditLog.action, 'raffle.not_drawn')))
    expect(audit?.after).toMatchObject({ reason: 'no_eligible_winner' })
  })

  it('keeps the two lists apart: an entry rule is not a winner rule, and a rule keeps its purpose', async () => {
    const manager = await admin('raffle_manager')
    const entry = await rule(manager, { conditions: [{ kind: 'phone_verified' }] })
    const win = await rule(manager, { purpose: 'win', conditions: [{ kind: 'kyc_complete' }] })
    expect(entry.purpose).toBe('entry')
    const body = (audience: Record<string, string[]>) => ({
      prizeName: 'Win rules',
      category: 'Phones',
      kind: 'phone',
      marketPriceNaira: 1000,
      entryPriceRaffs: 10,
      entriesTarget: 100,
      deadline: new Date(Date.now() + 86_400_000).toISOString(),
      prizes: [{ position: 1, prizeItem: 'Phone', prizeType: 'physical', costNaira: 1000 }],
      audience: { include: [], exclude: [], ...audience },
    })
    expect((await http.post('/admin/v1/raffles').set(manager).send(body({ rules: [win.id] }))).status).toBe(400)
    expect((await http.post('/admin/v1/raffles').set(manager).send(body({ winRules: [entry.id] }))).status).toBe(400)
    const made = await http.post('/admin/v1/raffles').set(manager).send(body({ rules: [entry.id], winRules: [win.id] }))
    expect(made.status, JSON.stringify(made.body)).toBe(201)

    const list = (await http.get('/admin/v1/entry-rules').set(manager)).body as AdminEntryRule[]
    expect(list.find((x) => x.id === win.id)).toMatchObject({ purpose: 'win', raffles: 1 })
    // Sending purpose on an edit does not move a rule to the other list
    const edited = await http.put(`/admin/v1/entry-rules/${win.id}`).set(manager).send({ name: win.name, purpose: 'entry', conditions: [{ kind: 'kyc_complete' }] })
    expect(edited.status).toBe(200)
    expect((edited.body as AdminEntryRule).purpose).toBe('win')
  })
})
