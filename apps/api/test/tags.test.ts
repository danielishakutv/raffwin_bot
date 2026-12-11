/**
 * Player tags (11 Dec): every player gets "Player"; "No raffles" keeps a
 * player out of every raffle; a raffle can be limited to some tags or keep
 * some out; raffle alerts only go to players who may enter.
 */
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import type { Profile, Raffle } from '@raffwin/shared'
import type { AdminTag, AdminUserDetail } from '@raffwin/shared/admin-types'
import { hashPassword, issueTicket } from '../src/admin/session'
import { identify } from '../src/admin/tags'
import { adminUsers, playerTags, users } from '../src/db/schema'
import { mayEnterSql } from '../src/services/tags'
import { createRaffle, credit, member as open } from './fixtures'
import { contactProof, initData, nigerianPhone, telegramId, testApp } from './helpers'
import { sql } from 'drizzle-orm'

const { http, db, ctx } = testApp()

async function member() {
  const m = await open(http)
  const res = await m.put('/v1/phone', { contactProof: contactProof(m.telegramId, nigerianPhone().slice(1)) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return m
}

async function admin(role: 'super_admin' | 'raffle_manager' | 'support' | 'viewer' = 'super_admin', tg = telegramId()) {
  const [a] = await db
    .insert(adminUsers)
    .values({ name: 'Tag Admin', username: `tag_${tg}`, telegramUsername: `tag${tg}`, telegramId: tg, role, passwordHash: await hashPassword('x'.repeat(16)) })
    .returning({ id: adminUsers.id })
  const ticket = await issueTicket(ctx, a!.id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { authorization: `Bearer ${res.body.token as string}` }
}

const system = async (kind: 'default' | 'blocked') => (await db.select().from(playerTags).where(eq(playerTags.system, kind)))[0]!

async function enter(m: Awaited<ReturnType<typeof member>>, raffleId: string) {
  await credit(db, m.userId, 100)
  return m.post('/v1/entries', { raffleId, qty: 1, idempotencyKey: randomUUID() })
}

async function newTag(a: { authorization: string }, name: string, extra: Record<string, unknown> = {}) {
  const res = await http.post('/admin/v1/tags').set(a).send({ name, ...extra })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return res.body as AdminTag
}

describe('player tags', () => {
  it('gives every new player the default tag, shown on their profile', async () => {
    const m = await member()
    const profile = (await m.get('/v1/profile')).body as Profile
    expect(profile.tagIds).toContain((await system('default')).id)
    expect(profile.rafflesBlocked).toBe(false)
  })

  it('keeps a player tagged "No raffles" out of every raffle, keeping what they hold', async () => {
    const a = await admin()
    const m = await member()
    const r = await createRaffle(db, { entryPriceRaffs: 10 })
    expect((await enter(m, r.id)).status).toBe(201)

    const blocked = await system('blocked')
    const set = await http.put(`/admin/v1/users/${m.userId}/tags`).set(a).send({ tagIds: [(await system('default')).id, blocked.id], reason: 'abuse' })
    expect(set.status, JSON.stringify(set.body)).toBe(200)

    const refused = await enter(m, r.id)
    expect(refused.status).toBe(403)
    expect(refused.body.error.code).toBe('NOT_ELIGIBLE')
    expect(refused.body.error.message).toMatch(/cannot enter raffles/)
    const detail = (await http.get(`/admin/v1/users/${m.userId}`).set(a)).body as AdminUserDetail
    expect(detail.user.tagIds).toContain(blocked.id)
  })

  it('limits a raffle to some tags and keeps others out', async () => {
    const a = await admin()
    const vip = await newTag(a, `VIP ${randomUUID().slice(0, 6)}`, { public: true, color: 'amber' })
    const staff = await newTag(a, `Staff ${randomUUID().slice(0, 6)}`)
    const [ada, bayo, chi] = [await member(), await member(), await member()]
    const r = await createRaffle(db, { entryPriceRaffs: 10, audience: { include: [vip.id], exclude: [staff.id], rules: [], winRules: [] } })

    // Players see who it is for (public tag name)
    const seen = ((await ada.get('/v1/raffles')).body as Raffle[]).find((x) => x.id === r.id)
    expect(seen?.audience.include).toEqual([{ id: vip.id, name: vip.name }])

    const notVip = await enter(ada, r.id)
    expect(notVip.status).toBe(403)
    expect(notVip.body.error.message).toContain(`only for ${vip.name} players`)

    // Tag by a pasted list: username with @, and a line that matches nobody
    const bayoName = ((await bayo.get('/v1/profile')).body as Profile).username
    const chiName = ((await chi.get('/v1/profile')).body as Profile).username
    const added = await http.post(`/admin/v1/tags/${vip.id}/players`).set(a).send({ action: 'add', players: [`@${bayoName}`, chiName, 'nobody_here_xyz'], reason: 'VIP list' })
    expect(added.status, JSON.stringify(added.body)).toBe(200)
    expect(added.body).toMatchObject({ changed: 2, matched: 2, notFound: ['nobody_here_xyz'], ambiguous: [] })
    expect((await enter(bayo, r.id)).status).toBe(201)

    // VIP but also staff: kept out
    await http.post(`/admin/v1/tags/${staff.id}/players`).set(a).send({ action: 'add', players: [chiName], reason: 'staff' })
    expect((await enter(chi, r.id)).status).toBe(403)

    const count = await http.post('/admin/v1/tags/audience-count').set(a).send({ include: [vip.id], exclude: [staff.id] })
    expect(count.body.players).toBe(1)
  })

  it('refuses a raffle naming a tag that does not exist', async () => {
    const a = await admin()
    const res = await http.post('/admin/v1/raffles').set(a).send({
      prizeName: 'Ghost tag',
      category: 'Phones',
      kind: 'phone',
      marketPriceNaira: 1000,
      entryPriceRaffs: 10,
      entriesTarget: 100,
      deadline: new Date(Date.now() + 86_400_000).toISOString(),
      prizes: [{ position: 1, prizeItem: 'Phone', prizeType: 'physical', costNaira: 1000 }],
      audience: { include: [randomUUID()], exclude: [] },
    })
    expect(res.status).toBe(400)
  })

  it('protects the built-in tags and who may manage tags', async () => {
    const boss = await admin()
    const manager = await admin('raffle_manager')
    const blocked = await system('blocked')
    expect((await http.put(`/admin/v1/tags/${blocked.id}`).set(boss).send({ name: blocked.name, blocksEntries: true, archived: true })).status).toBe(400)
    expect((await http.put(`/admin/v1/tags/${blocked.id}`).set(boss).send({ name: blocked.name, blocksEntries: false })).status).toBe(400)
    expect((await http.post('/admin/v1/tags').set(manager).send({ name: 'Nope' })).status).toBe(403)
    const dup = await http.post('/admin/v1/tags').set(boss).send({ name: blocked.name.toUpperCase() })
    expect(dup.status).toBe(400)
    // A raffle manager can still put tags on players
    const m = await member()
    expect((await http.put(`/admin/v1/users/${m.userId}/tags`).set(manager).send({ tagIds: [], reason: 'tidy up' })).status).toBe(200)
  })

  it('matches the SQL check to the app check (alerts reach only players who may enter)', async () => {
    const a = await admin()
    const vip = await newTag(a, `Gold ${randomUUID().slice(0, 6)}`)
    const [ada, bayo] = [await member(), await member()]
    await http.put(`/admin/v1/users/${bayo.userId}/tags`).set(a).send({ tagIds: [vip.id], reason: 'gold list' })
    const audience = sql`${JSON.stringify({ include: [vip.id], exclude: [] })}::jsonb`
    const rows = (await db.execute(sql`select u.id, ${mayEnterSql(sql`u.id`, audience)} as ok from users u where u.id in (${ada.userId}::uuid, ${bayo.userId}::uuid)`)).rows as { id: string; ok: boolean }[]
    expect(Object.fromEntries(rows.map((r) => [r.id, r.ok]))).toEqual({ [ada.userId]: false, [bayo.userId]: true })
  })

  it('lets only admins who can suspend add or remove a blocking tag, and nobody tag themselves', async () => {
    const manager = await admin('raffle_manager')
    const support = await admin('support')
    const blocked = await system('blocked')
    const plain = await system('default')
    const m = await member()

    // A raffle manager may tag, but not block
    const refused = await http.put(`/admin/v1/users/${m.userId}/tags`).set(manager).send({ tagIds: [plain.id, blocked.id], reason: 'trying' })
    expect(refused.status, JSON.stringify(refused.body)).toBe(403)
    const bulk = await http.post(`/admin/v1/tags/${blocked.id}/players`).set(manager).send({ action: 'add', players: [String(m.telegramId)], reason: 'trying' })
    expect(bulk.status, JSON.stringify(bulk.body)).toBe(403)
    // Support may (they can suspend), and a reason is required
    expect((await http.put(`/admin/v1/users/${m.userId}/tags`).set(support).send({ tagIds: [plain.id, blocked.id] })).status).toBe(400)
    expect((await http.put(`/admin/v1/users/${m.userId}/tags`).set(support).send({ tagIds: [plain.id, blocked.id], reason: 'abuse' })).status).toBe(200)
    // ...and the raffle manager cannot take it off again either
    expect((await http.put(`/admin/v1/users/${m.userId}/tags`).set(manager).send({ tagIds: [plain.id], reason: 'undo' })).status).toBe(403)

    // An admin's own player account is off limits, even to a super admin
    const me = await member()
    const boss = await admin('super_admin', me.telegramId)
    const own = await http.put(`/admin/v1/users/${me.userId}/tags`).set(boss).send({ tagIds: [plain.id, blocked.id], reason: 'my own' })
    expect(own.status, JSON.stringify(own.body)).toBe(403)
    expect((await http.post(`/admin/v1/tags/${plain.id}/players`).set(boss).send({ action: 'remove', players: [String(me.telegramId)], reason: 'my own' })).status).toBe(403)
  })

  it('reads each pasted line as one kind of identifier and refuses lines that match two players', async () => {
    expect(identify('@12345')).toEqual({ kind: 'username', value: '12345' })
    expect(identify('Ada_Obi')).toEqual({ kind: 'username', value: 'ada_obi' })
    expect(identify('08031234567')).toEqual({ kind: 'phone', value: '+2348031234567' })
    expect(identify('+234 803 123 4567')).toEqual({ kind: 'phone', value: '+2348031234567' })
    // Ten digits that also look like a phone without its 0 are a Telegram id
    expect(identify('7012345678')).toEqual({ kind: 'telegram', value: 7012345678 })
    expect(identify('5720065937')).toEqual({ kind: 'telegram', value: 5720065937 })
    expect(identify('not a name!')).toEqual({ kind: 'invalid' })

    const a = await admin()
    const tag = await newTag(a, `Lagos ${randomUUID().slice(0, 6)}`)
    const [ada, bayo, chi] = [await member(), await member(), await member()]
    const adaProfile = (await ada.get('/v1/profile')).body as Profile
    // Bayo's Telegram username is Chi's app username: that line names two players
    const chiName = ((await chi.get('/v1/profile')).body as Profile).username
    await db.update(users).set({ tgUsername: chiName }).where(eq(users.id, bayo.userId))
    const res = await http
      .post(`/admin/v1/tags/${tag.id}/players`)
      .set(a)
      .send({ action: 'add', players: [`0${adaProfile.phone!.slice(4)}`, String(bayo.telegramId), chiName], reason: 'Lagos list' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ changed: 2, matched: 2, notFound: [], ambiguous: [chiName] })
    const tagged = await db.select({ u: sql<string>`user_id` }).from(sql`user_tags`).where(sql`tag_id = ${tag.id}`)
    expect(tagged.map((r) => r.u).sort()).toEqual([ada.userId, bayo.userId].sort())
  })
})
