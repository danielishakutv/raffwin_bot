/**
 * The seams the web platform packages plug into (package F2): router files
 * mounted where the spec puts them, the limiters of spec 8.1.1 and 8.4.4,
 * enqueue without a Telegram id, can(caller, permission), the worker hook
 * loops, and requireAuth marking a session used (spec 8.1.3).
 */
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import supertest from 'supertest'
import { describe, expect, it } from 'vitest'
import { ADMIN_PERMISSIONS, DEFAULT_ROLES } from '@raffwin/shared/admin-web'
import { createApp, STRICT_AUTH_PATHS } from '../src/app'
import { callerForRole, can, PERMISSIONS, permissionList, rolePermissions } from '../src/admin/permissions'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminUsers, auditLog, notifications, sessions } from '../src/db/schema'
import { LOCK_KEYS } from '../src/lib/locks'
import { enqueue } from '../src/services/notify'
import { HOOK_LOOPS } from '../src/services/worker'
import { member, webMember } from './fixtures'
import { initData, telegramId, testApp } from './helpers'

const app = testApp()
const { http, db, ctx, clock } = app

describe('enqueue(db, { userId, ... })', () => {
  it('writes one Telegram row, taking the Telegram id from the player row (and the inbox copy, spec 3.3)', async () => {
    const m = await member(http)
    const key = `seam:${randomUUID()}`
    const notBefore = new Date(Date.now() + 3_600_000)
    expect(await enqueue(db, { userId: m.userId, kind: 'system', text: '<b>hi</b>', title: 'Hi', link: '/wallet', dedupeKey: key, notBefore })).toBe('queued')
    const all = await db.select().from(notifications).where(and(eq(notifications.userId, m.userId), eq(notifications.dedupeKey, key)))
    expect(all.map((r) => r.channel).sort()).toEqual(['inapp', 'telegram'])
    const rows = all.filter((r) => r.channel === 'telegram')
    expect(rows[0]).toMatchObject({ channel: 'telegram', telegramId: m.telegramId, kind: 'system', text: '<b>hi</b>', title: 'Hi', link: '/wallet', status: 'pending', buttons: null })
    expect(rows[0]?.notBefore.toISOString()).toBe(notBefore.toISOString())
    expect(await enqueue(db, { userId: m.userId, kind: 'system', text: 'again', dedupeKey: key })).toBe('duplicate')
  })

  it('stores buttons as JSON and defaults not_before to now', async () => {
    const m = await member(http)
    const before = Date.now() - 5_000
    const buttons = [[{ text: 'Open', webApp: 'https://app.example/#/wallet' }]]
    expect(await enqueue(db, { userId: m.userId, kind: 'credit', text: 'x', buttons })).toBe('queued')
    const [row] = await db.select().from(notifications).where(and(eq(notifications.userId, m.userId), eq(notifications.kind, 'credit'), eq(notifications.channel, 'telegram')))
    expect(row?.buttons).toEqual(buttons)
    expect(row?.notBefore.getTime()).toBeGreaterThan(before)
  })

  it('writes no Telegram row for a player without a Telegram id, and nothing for no player at all', async () => {
    const w = await webMember(app)
    // A web account is reached in its inbox (and by text or email where the kind takes them), never by the bot
    expect(await enqueue(db, { userId: w.userId, kind: 'credit', text: 'x', dedupeKey: 'k' })).toBe('queued')
    const rows = await db.select().from(notifications).where(eq(notifications.userId, w.userId))
    expect(rows.map((r) => r.channel)).toContain('inapp')
    expect(rows.map((r) => r.channel)).not.toContain('telegram')
    expect(await enqueue(db, { userId: randomUUID(), kind: 'credit', text: 'x' })).toBe('unreachable')
  })

  it('works inside a transaction and rolls back with it', async () => {
    const m = await member(http)
    await expect(
      db.transaction(async (tx) => {
        expect(await enqueue(tx, { userId: m.userId, kind: 'system', text: 'in tx' })).toBe('queued')
        throw new Error('roll back')
      }),
    ).rejects.toThrow('roll back')
    expect(await db.select().from(notifications).where(and(eq(notifications.userId, m.userId), eq(notifications.text, 'in tx')))).toHaveLength(0)
  })
})

describe('can(caller, permission)', () => {
  it('the built-in roles hold what migration 0028 seeded, super_admin everything, anything else nothing', async () => {
    expect([...PERMISSIONS].sort()).toEqual([...ADMIN_PERMISSIONS].sort())
    for (const role of DEFAULT_ROLES) {
      expect([...(await rolePermissions(ctx, role.key))].sort()).toEqual([...role.permissions].sort())
    }
    expect((await rolePermissions(ctx, 'super_admin')).size).toBe(ADMIN_PERMISSIONS.length)
    expect((await rolePermissions(ctx, 'night_shift')).size).toBe(0)
  })

  it('checks the caller set, not the role name', async () => {
    const finance = await callerForRole(ctx, 'finance')
    expect(can(finance, 'payments.read')).toBe(true)
    expect(can(finance, 'books.write')).toBe(true)
    expect(can(finance, 'roles.manage')).toBe(false)
    expect(can({ role: 'super_admin', permissions: new Set() }, 'raffles.read')).toBe(false)
    const superAdmin = await callerForRole(ctx, 'super_admin')
    for (const p of ['roles.manage', 'integrations.manage', 'payments.manage', 'books.read', 'alerts.receive', 'users.claim_link'] as const) {
      expect(can(superAdmin, p)).toBe(true)
    }
    // Catalogue order, whatever order the set was built in
    expect(permissionList(new Set(['books.read', 'overview.read']))).toEqual(['overview.read', 'books.read'])
  })
})

/** A bound admin signed in through the moved /auth/ticket route */
async function signedInAdmin(role: string) {
  const tg = telegramId()
  const [row] = await db
    .insert(adminUsers)
    .values({ telegramId: tg, telegramUsername: `tg${tg}`, username: `u${tg}`, name: `${role} admin`, role, passwordHash: await hashPassword('pw') })
    .returning({ id: adminUsers.id })
  const id = row?.id as string
  const ticket = await issueTicket(ctx, id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { id, token: res.body.token as string, me: res.body.admin as { permissions: string[] } }
}

describe('admin router files', () => {
  it('the moved sign-in and /me routes answer with the role permissions, and every request is still audited by route', async () => {
    const a = await signedInAdmin('finance')
    expect(a.me.permissions).toContain('payments.read')
    expect(a.me.permissions).not.toContain('raffles.write')
    const me = await http.get('/admin/v1/me').set('authorization', `Bearer ${a.token}`)
    expect(me.status).toBe(200)
    expect(me.body.permissions).toEqual(a.me.permissions)

    // The audit row is written after the response: wait for it
    let audited = false
    for (let i = 0; i < 40 && !audited; i++) {
      const rows = await db
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.adminId, a.id), eq(auditLog.action, 'admin.request'), eq(auditLog.targetId, 'GET /admin/v1/me')))
      audited = rows.length > 0
      if (!audited) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(audited).toBe(true)
  })

  it('the moved team, admins and broadcast routes keep their permissions', async () => {
    const viewer = await signedInAdmin('viewer')
    const as = (path: string) => http.get(path).set('authorization', `Bearer ${viewer.token}`)
    expect((await as('/admin/v1/team')).status).toBe(200)
    expect((await as('/admin/v1/admins')).status).toBe(403)
    expect((await as('/admin/v1/broadcasts')).status).toBe(200)
    expect((await as('/admin/v1/engagement')).status).toBe(200)
    const send = await http.post('/admin/v1/broadcasts').set('authorization', `Bearer ${viewer.token}`).send({})
    expect(send.status).toBe(403)
  })

  it('the empty package routers answer like paths that do not exist', async () => {
    const a = await signedInAdmin('super_admin')
    // /admin/v1/integrations is filled in by the messaging package (A2)
    expect((await http.get('/admin/v1/integrations').set('authorization', `Bearer ${a.token}`)).status).toBe(200)
    for (const path of ['/admin/v1/roles', '/admin/v1/books/accounts', '/admin/v1/payments']) {
      const res = await http.get(path).set('authorization', `Bearer ${a.token}`)
      expect(res.status, path).toBe(404)
      expect(res.body.error.code).toBe('NOT_FOUND')
    }
  })
})

describe('player router files', () => {
  it('the moved auth routes work at /v1/auth', async () => {
    const m = await member(http)
    // Logout needs X-Raffwin: 1 since the refresh cookie (spec 1.2); the bearer names the session
    const out = await m.post('/v1/auth/logout', {}).set('X-Raffwin', '1')
    expect(out.status).toBe(204)
    expect((await m.get('/v1/profile')).status).toBe(401)
  })

  it('the empty package routers answer like paths that do not exist', async () => {
    const w = await webMember(app)
    // /v1/account and /v1/public are filled in by the player auth package (A1),
    // /v1/inbox by the messaging package (A2)
    expect((await w.get('/v1/inbox')).status).toBe(200)
    for (const path of ['/v1/topup/options']) {
      expect((await w.get(path)).status, path).toBe(404)
    }
    const hook = await http.post('/paystack/webhook').set('content-type', 'application/json').send('{"event":"charge.success"}')
    expect(hook.status).toBe(404)
    expect(hook.body.error.code).toBe('NOT_FOUND')
  })
})

describe('limiters (spec 8.1.1, 8.4.4)', () => {
  // One app per test: express-rate-limit keeps its counts in memory per app
  const limited = (limits: { global: number; auth: number; webhook?: number }) => supertest(createApp(ctx, { rateLimits: limits }))

  it('sign-in, sign-up, reset, claim, code and Telegram share one strict budget; refresh and logout do not use it', async () => {
    expect(STRICT_AUTH_PATHS).toEqual(['/v1/auth/signup', '/v1/auth/login', '/v1/auth/reset', '/v1/auth/claim', '/v1/auth/code', '/v1/auth/telegram'])
    const h = limited({ global: 1_000, auth: 3 })
    expect((await h.post('/v1/auth/login').send({})).status).not.toBe(429)
    expect((await h.post('/v1/auth/signup/start').send({})).status).not.toBe(429)
    expect((await h.post('/v1/auth/code/resend').send({})).status).not.toBe(429)
    expect((await h.post('/v1/auth/telegram').send({})).status).toBe(429)
    expect((await h.post('/v1/auth/reset/start').send({})).status).toBe(429)
    expect((await h.post('/v1/auth/claim/check').send({})).status).toBe(429)
    for (let i = 0; i < 6; i++) {
      expect((await h.post('/v1/auth/refresh').send({})).status).not.toBe(429)
      expect((await h.post('/v1/auth/logout').send({})).status).not.toBe(429)
    }
  })

  it('admin password reset and trusted-device sign-in have the strict limiter', async () => {
    const h = limited({ global: 1_000, auth: 2 })
    for (const path of ['/admin/v1/auth/reset/check', '/admin/v1/auth/device/browser']) {
      expect((await h.post(path).send({})).status, path).not.toBe(429)
      expect((await h.post(path).send({})).status, path).not.toBe(429)
      expect((await h.post(path).send({})).status, path).toBe(429)
    }
  })

  it('the Paystack webhook has a limiter of its own, outside /v1', async () => {
    const h = limited({ global: 1, auth: 1, webhook: 2 })
    expect((await h.post('/paystack/webhook').send('{}')).status).toBe(404)
    expect((await h.post('/paystack/webhook').send('{}')).status).toBe(404)
    expect((await h.post('/paystack/webhook').send('{}')).status).toBe(429)
  })
})

describe('requireAuth marks the session used (spec 8.1.3)', () => {
  it('sets last_used_at on the first request, then moves it at most every 5 minutes', async () => {
    const w = await webMember(app)
    const lastUsed = async () => (await db.select({ at: sessions.lastUsedAt }).from(sessions).where(eq(sessions.userId, w.userId)))[0]?.at ?? null
    expect(await lastUsed()).toBeNull()
    expect((await w.get('/v1/profile')).status).toBe(200)
    const first = await lastUsed()
    expect(first).not.toBeNull()
    expect((await w.get('/v1/profile')).status).toBe(200)
    expect((await lastUsed())?.getTime()).toBe(first?.getTime())
    clock.advance(6 * 60)
    expect((await w.get('/v1/profile')).status).toBe(200)
    expect((await lastUsed())?.getTime()).toBeGreaterThan(first?.getTime() ?? 0)
  })
})

describe('worker hook loops', () => {
  it('each has its own lock key, none shared with the older loops; the outbound one reports its counts', async () => {
    expect(HOOK_LOOPS.map((h) => h.name)).toEqual(['outbound', 'reconcile'])
    expect(HOOK_LOOPS.map((h) => h.lockKey)).toEqual([LOCK_KEYS.outboundSender, LOCK_KEYS.paymentReconcile])
    const old: number[] = [LOCK_KEYS.outboxSender, LOCK_KEYS.scheduler, LOCK_KEYS.draws]
    expect(HOOK_LOOPS.some((h) => old.includes(h.lockKey))).toBe(false)
    const [outbound, reconcile] = HOOK_LOOPS
    const counts = await outbound!.tick(ctx)
    for (const value of Object.values(counts)) expect(typeof value).toBe('number')
    expect(counts).toHaveProperty('sent')
    expect(await reconcile!.tick(ctx)).toEqual({})
  })
})
