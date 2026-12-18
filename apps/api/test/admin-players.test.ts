/**
 * Players without Telegram in the admin (spec 8.4.6): a player named by id,
 * username, phone (+234 or 0), email or Telegram id; the "Holds Raffs" and
 * "Not claimed yet" filters and their CSV; one-time account links for
 * Telegram players nobody can reach. The schema is shared: every check looks
 * at this file's own players.
 */
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import type { AdminUserSummary } from '@raffwin/shared/admin-types'
import { resolvePlayer } from '../src/admin/operations'
import { hashPassword, issueTicket } from '../src/admin/session'
import { accountClaimTokens, adminUsers, auditLog, users } from '../src/db/schema'
import { sha256Hex } from '../src/lib/crypto'
import { credit, member, webMember } from './fixtures'
import { initData, telegramId, testApp } from './helpers'

const APP_URL = 'https://raffwintest.example/'
const app = testApp({ PUBLIC_APP_URL: APP_URL })
const { http, db, ctx } = app

interface Admin {
  id: string
  token: string
}

async function makeAdmin(role: string): Promise<Admin> {
  const tg = telegramId()
  const [row] = await db
    .insert(adminUsers)
    .values({ telegramId: tg, telegramUsername: `pl${tg}`, username: `pl_${tg}`, name: `Players ${role}`, role, passwordHash: await hashPassword('pw'), lastLoginAt: new Date() })
    .returning({ id: adminUsers.id })
  const ticket = await issueTicket(ctx, row!.id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { id: row!.id, token: res.body.token as string }
}

const boss = await makeAdmin('super_admin')
const auth = (a: Admin) => ({ authorization: `Bearer ${a.token}` })
const get = (path: string, a: Admin = boss) => http.get(path).set(auth(a))
const post = (path: string, body: object = {}, a: Admin = boss) => http.post(path).set(auth(a)).send(body)
const search = async (q: string, filter?: string) =>
  ((await get(`/admin/v1/users?q=${encodeURIComponent(q)}${filter ? `&filter=${filter}` : ''}`)).body as AdminUserSummary[]).map((u) => u.id)

describe('player handles', () => {
  it('finds a web player by id, username, phone typed either way, and email; a Telegram player by Telegram id', async () => {
    const w = await webMember(app, { email: true })
    const t = await member(http)
    const local = `0${(w.phone as string).slice(4)}`
    for (const handle of [w.userId, w.username, `@${w.username}`, w.phone as string, local, (w.email as string).toUpperCase()]) {
      expect((await resolvePlayer(db, handle))?.id, handle).toBe(w.userId)
      expect(await search(handle), handle).toContain(w.userId)
    }
    expect((await resolvePlayer(db, String(t.telegramId)))?.id).toBe(t.userId)
    expect(await search(String(t.telegramId))).toContain(t.userId)
    expect(await resolvePlayer(db, 'nobody-at-all@example.com')).toBeNull()
    expect(await resolvePlayer(db, '!!')).toBeNull()
  })

  it('assigns a referrer named by phone or email', async () => {
    const referrer = await webMember(app, { email: true })
    const a = await member(http)
    const res = await post(`/admin/v1/users/${a.userId}/referrer`, { referrer: `0${(referrer.phone as string).slice(4)}`, reason: 'Invited them in person' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const [row] = await db.select({ by: users.referredByUserId }).from(users).where(eq(users.id, a.userId))
    expect(row?.by).toBe(referrer.userId)
    const b = await member(http)
    expect((await post(`/admin/v1/users/${b.userId}/referrer`, { referrer: referrer.email as string, reason: 'Invited them by email' })).status).toBe(200)
  })

  it('summaries carry the web fields', async () => {
    const w = await webMember(app, { email: true })
    const [summary] = ((await get(`/admin/v1/users?q=${w.username}`)).body as AdminUserSummary[]).filter((u) => u.id === w.userId)
    expect(summary).toMatchObject({ telegramId: null, hasPassword: true, emailVerified: true, claimedAt: null })
  })
})

describe('filters and the CSV', () => {
  it('"Holds Raffs" and "Not claimed yet"', async () => {
    const tag = randomUUID().slice(0, 6)
    const rich = await member(http, { username: `rich_${tag}` })
    await credit(db, rich.userId, 250)
    const web = await webMember(app, { username: `webby_${tag}` })
    expect(await search(tag, 'holds_raffs')).toEqual([rich.userId])
    const unclaimed = await search(tag, 'unclaimed')
    expect(unclaimed).toContain(rich.userId)
    expect(unclaimed).not.toContain(web.userId)
    expect((await get('/admin/v1/users?filter=nonsense')).status).toBe(400)
  })

  it('exports name, phone, balance and claimed for the same search and filter', async () => {
    const tag = randomUUID().slice(0, 6)
    const rich = await member(http, { username: `csv_${tag}` })
    await credit(db, rich.userId, 1234)
    await webMember(app, { username: `csvw_${tag}`, fullName: '=SUM(A1)' })
    const res = await get(`/admin/v1/users/export.csv?q=${tag}`)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/text\/csv/)
    const lines = res.text.replace(/^﻿/, '').trim().split('\r\n')
    expect(lines[0]).toBe('Name,Username,Phone,Balance (Raffs),Claimed')
    expect(lines.find((l) => l.includes(`csv_${tag}`))).toMatch(/,1234,No$/)
    expect(lines.find((l) => l.includes(`csvw_${tag}`))).toMatch(/^'=SUM\(A1\),.*,Not needed$/)
    const only = await get(`/admin/v1/users/export.csv?q=${tag}&filter=holds_raffs`)
    expect(only.text.trim().split('\r\n')).toHaveLength(2)
    const viewerless = await makeAdmin('no_role_here')
    expect((await get('/admin/v1/users/export.csv', viewerless)).status).toBe(403)
  })
})

describe('account links', () => {
  it('gives a super admin a one-time link for a Telegram player, once; only its hash is stored, a new one voids the old', async () => {
    const t = await member(http)
    expect((await post(`/admin/v1/users/${t.userId}/claim-link`, {})).status).toBe(400)
    const res = await post(`/admin/v1/users/${t.userId}/claim-link`, { reason: 'Lost access to Telegram' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.link).toMatch(/^https:\/\/raffwintest\.example\/claim#t=[A-Za-z0-9_-]{40,}$/)
    const token = (res.body.link as string).split('#t=')[1] as string
    expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 13 * 86_400_000)
    const [row] = await db.select().from(accountClaimTokens).where(eq(accountClaimTokens.tokenHash, sha256Hex(token)))
    expect(row).toMatchObject({ userId: t.userId, source: 'admin', createdByAdminId: boss.id, usedAt: null, voidedAt: null })
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.action, 'user.claim_link'), eq(auditLog.targetId, t.userId)))
    expect(audits).toHaveLength(1)
    expect(JSON.stringify(audits[0])).not.toContain(token)
    const again = await post(`/admin/v1/users/${t.userId}/claim-link`, { reason: 'Sent it to the wrong chat' })
    expect(again.status).toBe(200)
    const [old] = await db.select().from(accountClaimTokens).where(eq(accountClaimTokens.id, row!.id))
    expect(old?.voidedAt).not.toBeNull()
  })

  it('refuses a web player, a player who already set a password, and an admin without users.claim_link', async () => {
    const w = await webMember(app)
    expect((await post(`/admin/v1/users/${w.userId}/claim-link`, { reason: 'Try a web player' })).status).toBe(400)
    const t = await member(http)
    await db.update(users).set({ passwordHash: await hashPassword('claimed-password-123'), passwordSetAt: new Date() }).where(eq(users.id, t.userId))
    expect((await post(`/admin/v1/users/${t.userId}/claim-link`, { reason: 'Already claimed' })).status).toBe(400)
    const support = await makeAdmin('support')
    const fresh = await member(http)
    expect((await post(`/admin/v1/users/${fresh.userId}/claim-link`, { reason: 'Not mine to give' }, support)).status).toBe(403)
  })
})

describe('making a player an admin', () => {
  it('a web player needs an email for their sign-in codes', async () => {
    const w = await webMember(app, { email: true })
    const name = `wa_${randomUUID().slice(0, 6)}`
    expect((await post(`/admin/v1/users/${w.userId}/make-admin`, { name: 'Web Admin', username: name, role: 'viewer' })).status).toBe(400)
    const ok = await post(`/admin/v1/users/${w.userId}/make-admin`, { name: 'Web Admin', username: name, role: 'viewer', email: w.email })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(ok.body.admin).toMatchObject({ email: w.email, telegramBound: false })
    // The player's detail shows the admin, matched by email
    expect((await get(`/admin/v1/users/${w.userId}`)).body.admin).toMatchObject({ name: 'Web Admin', role: 'viewer' })
  })
})
