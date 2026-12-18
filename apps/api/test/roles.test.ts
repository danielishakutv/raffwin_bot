/**
 * Roles in the database and their guards (spec 4.2, 8.4.5), one by one. Runs
 * in a schema of its own, so the count of super admins is this file's alone
 * and the roles it makes and archives reach no other file.
 */
import { randomUUID } from 'node:crypto'
import { and, eq, gte, ne } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { ADMIN_PERMISSIONS, SUPER_ADMIN_ROLE } from '@raffwin/shared/admin-web'
import * as admins from '../src/admin/admins'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminUsers, auditLog, securityEvents } from '../src/db/schema'
import { initData, isolatedSchema, telegramId, testApp } from './helpers'

const schema = await isolatedSchema('roles')
const { http, db, ctx } = testApp({}, { schema })

interface Admin {
  id: string
  token: string
}

async function makeAdmin(role: string): Promise<Admin> {
  const tg = telegramId()
  const [row] = await db
    .insert(adminUsers)
    .values({ telegramId: tg, telegramUsername: `rl${tg}`, username: `rl_${tg}`, name: `${role} admin`, role, passwordHash: await hashPassword('pw'), lastLoginAt: new Date() })
    .returning({ id: adminUsers.id })
  const id = row!.id
  const ticket = await issueTicket(ctx, id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { id, token: res.body.token as string }
}

const auth = (a: Admin) => ({ authorization: `Bearer ${a.token}` })
const get = (a: Admin, path: string) => http.get(path).set(auth(a))
const post = (a: Admin, path: string, body: object = {}) => http.post(path).set(auth(a)).send(body)
const put = (a: Admin, path: string, body: object) => http.put(path).set(auth(a)).send(body)

const unique = (label: string) => `${label} ${randomUUID().slice(0, 6)}`

/** A role made by a super admin, for the tests to hand out */
async function roleWith(boss: Admin, permissions: string[], label = 'Custom'): Promise<string> {
  const res = await post(boss, '/admin/v1/roles', { name: unique(label), description: 'For a test', permissions })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return res.body.key as string
}

describe('the roles list', () => {
  it('lists the seeded roles with members, the catalogue and its groups; roles.manage only', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const res = await get(boss, '/admin/v1/roles')
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const keys = (res.body.roles as { key: string }[]).map((r) => r.key)
    expect(keys).toEqual(expect.arrayContaining(['super_admin', 'raffle_manager', 'finance', 'support', 'viewer']))
    const sup = (res.body.roles as { key: string; isSystem: boolean; permissions: string[]; members: number }[]).find((r) => r.key === 'super_admin')
    expect(sup).toMatchObject({ isSystem: true })
    expect(sup?.permissions).toHaveLength(ADMIN_PERMISSIONS.length)
    expect(sup?.members).toBeGreaterThanOrEqual(1)
    expect(res.body.catalogue).toHaveLength(ADMIN_PERMISSIONS.length)
    expect(res.body.groups.length).toBeGreaterThan(3)
    const viewer = await makeAdmin('viewer')
    expect((await get(viewer, '/admin/v1/roles')).status).toBe(403)
  })
})

describe('making and editing roles', () => {
  it('creates a role keyed by its name, audited with a security event, and the name stays unique', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const since = new Date(Date.now() - 1000)
    const name = unique('Night Desk')
    const res = await post(boss, '/admin/v1/roles', { name, description: 'Evenings', permissions: ['users.read', 'overview.read', 'users.read'] })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body.key).toMatch(/^night_desk_[a-z0-9]+$/)
    // Duplicates dropped, in catalogue order
    expect(res.body.permissions).toEqual(['overview.read', 'users.read'])
    expect(res.body.members).toBe(0)
    const dup = await post(boss, '/admin/v1/roles', { name: name.toUpperCase(), permissions: [] })
    expect(dup.status).toBe(400)
    expect(dup.body.error.fields).toMatchObject({ name: 'Taken' })
    const events = await db.select().from(securityEvents).where(and(eq(securityEvents.kind, 'admin_role_changed'), gte(securityEvents.occurredAt, since)))
    expect(events.length).toBeGreaterThanOrEqual(1)
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.action, 'role.create'), eq(auditLog.targetId, res.body.key)))
    expect(audits).toHaveLength(1)
  })

  it('refuses an unknown permission', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    expect((await post(boss, '/admin/v1/roles', { name: unique('Bad'), permissions: ['everything.please'] })).status).toBe(400)
  })

  it('never edits, renames or archives super_admin', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    expect((await put(boss, '/admin/v1/roles/super_admin', { name: 'Owner', permissions: [] })).status).toBe(403)
    expect((await post(boss, '/admin/v1/roles/super_admin/archive', { reason: 'tidy up the list' })).status).toBe(403)
  })

  it('only a super admin puts roles.manage, admins.manage or integrations.manage on a role', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const keeperRole = await roleWith(boss, ['roles.manage', 'users.read', 'overview.read'], 'Keeper')
    const keeper = await makeAdmin(keeperRole)
    for (const p of ['roles.manage', 'admins.manage', 'integrations.manage']) {
      const res = await post(keeper, '/admin/v1/roles', { name: unique('Try'), permissions: [p] })
      expect(res.status, p).toBe(403)
    }
  })

  it('a role cannot be given what the editor cannot do; what they hold is fine', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const keeperRole = await roleWith(boss, ['roles.manage', 'users.read', 'overview.read'], 'Keeper')
    const keeper = await makeAdmin(keeperRole)
    expect((await post(keeper, '/admin/v1/roles', { name: unique('Reset'), permissions: ['system.reset'] })).status).toBe(403)
    const ok = await post(keeper, '/admin/v1/roles', { name: unique('Reader'), permissions: ['users.read'] })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    // Editing: only a role whose every permission the editor holds (carry-forward 9), and adding one is checked too
    const wide = await roleWith(boss, ['users.read', 'finance.read'], 'Wide')
    expect((await put(keeper, `/admin/v1/roles/${wide}`, { name: unique('Wide again'), permissions: ['users.read', 'finance.read'] })).status).toBe(403)
    expect((await put(keeper, `/admin/v1/roles/${wide}`, { name: unique('Narrowed'), permissions: ['users.read'] })).status).toBe(403)
    const narrow = await roleWith(boss, ['users.read'], 'Narrow')
    expect((await put(keeper, `/admin/v1/roles/${narrow}`, { name: unique('Narrow again'), permissions: ['users.read', 'overview.read'] })).status).toBe(200)
    expect((await put(keeper, `/admin/v1/roles/${narrow}`, { name: unique('Wider'), permissions: ['users.read', 'finance.write'] })).status).toBe(403)
  })

  it('an edit reaches the members at once (the permission cache is cleared)', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const role = await roleWith(boss, ['overview.read'], 'Grows')
    const member = await makeAdmin(role)
    expect((await get(member, '/admin/v1/users')).status).toBe(403)
    expect((await put(boss, `/admin/v1/roles/${role}`, { name: unique('Grown'), permissions: ['overview.read', 'users.read'] })).status).toBe(200)
    expect((await get(member, '/admin/v1/users')).status).toBe(200)
    expect((await get(member, '/admin/v1/me')).body.permissions).toContain('users.read')
  })

  it('archives a role only while nobody holds it; an archived role is not given to anyone', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const held = await roleWith(boss, ['overview.read'], 'Held')
    await makeAdmin(held)
    const refused = await post(boss, `/admin/v1/roles/${held}/archive`, { reason: 'no longer needed' })
    expect(refused.status).toBe(400)
    expect(refused.body.error.message).toMatch(/1 admin account holds/)
    const free = await roleWith(boss, ['overview.read'], 'Free')
    const archived = await post(boss, `/admin/v1/roles/${free}/archive`, { reason: 'no longer needed' })
    expect(archived.status, JSON.stringify(archived.body)).toBe(200)
    expect(archived.body.archivedAt).not.toBeNull()
    const someone = await makeAdmin('viewer')
    const assign = await put(boss, `/admin/v1/admins/${someone.id}/role`, { role: free, reason: 'move them over' })
    expect(assign.status).toBe(400)
    expect((await put(boss, `/admin/v1/roles/${free}`, { name: unique('Back'), permissions: [] })).status).toBe(400)
  })

  it('an admin whose role has no live row has no permissions', async () => {
    const ghost = await makeAdmin('no_such_role')
    const me = await get(ghost, '/admin/v1/me')
    expect(me.status).toBe(200)
    expect(me.body.permissions).toEqual([])
    expect(me.body.roleName).toBe('no_such_role')
    expect((await get(ghost, '/admin/v1/users')).status).toBe(403)
  })
})

describe('giving an admin a role', () => {
  it('changes the role with a reason, audited before and after, and it applies at once', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const v = await makeAdmin('viewer')
    expect((await get(v, '/admin/v1/finance')).status).toBe(403)
    const res = await put(boss, `/admin/v1/admins/${v.id}/role`, { role: 'finance', reason: 'joined the money team' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toMatchObject({ role: 'finance', roleName: 'Finance' })
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.action, 'admin.role.change'), eq(auditLog.targetId, v.id)))
    expect(audit?.before).toEqual({ role: 'viewer' })
    expect(audit?.after).toMatchObject({ role: 'finance', reason: 'joined the money team' })
    expect((await get(v, '/admin/v1/me')).body.role).toBe('finance')
  })

  it('nobody changes their own role', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const res = await put(boss, `/admin/v1/admins/${boss.id}/role`, { role: 'viewer', reason: 'step back a bit' })
    expect(res.status).toBe(403)
  })

  it('only a role the actor holds all of; super_admin only from a super admin; a super admin is moved only by one', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const keeperRole = await roleWith(boss, ['roles.manage', 'users.read', 'overview.read'], 'Keeper')
    const keeper = await makeAdmin(keeperRole)
    const v = await makeAdmin('viewer')
    // finance holds what the keeper does not
    expect((await put(keeper, `/admin/v1/admins/${v.id}/role`, { role: 'finance', reason: 'try to promote' })).status).toBe(403)
    expect((await put(keeper, `/admin/v1/admins/${v.id}/role`, { role: SUPER_ADMIN_ROLE, reason: 'try to promote' })).status).toBe(403)
    expect((await put(keeper, `/admin/v1/admins/${boss.id}/role`, { role: 'viewer', reason: 'try to demote' })).status).toBe(403)
    const reader = await roleWith(boss, ['users.read'], 'Reader')
    const viewerOnly = await roleWith(boss, ['overview.read'], 'Overview')
    const r = await makeAdmin(viewerOnly)
    expect((await put(keeper, `/admin/v1/admins/${r.id}/role`, { role: reader, reason: 'a role they hold' })).status).toBe(200)
    // A super admin may make someone a super admin
    expect((await put(boss, `/admin/v1/admins/${v.id}/role`, { role: SUPER_ADMIN_ROLE, reason: 'second owner' })).status).toBe(200)
  })

  it('super admin accounts are created, reset, disabled and enabled by super admins only', async () => {
    const boss = await makeAdmin(SUPER_ADMIN_ROLE)
    const leadRole = await roleWith(boss, ['admins.manage', 'overview.read'], 'Lead')
    const lead = await makeAdmin(leadRole)
    const other = await makeAdmin(SUPER_ADMIN_ROLE)
    const name = `sa_${randomUUID().slice(0, 6)}`
    expect((await post(lead, '/admin/v1/admins', { name: 'New Owner', username: name, email: `${name}@example.com`, role: SUPER_ADMIN_ROLE })).status).toBe(403)
    expect((await post(lead, `/admin/v1/admins/${other.id}/reset-password`)).status).toBe(403)
    expect((await post(lead, `/admin/v1/admins/${other.id}/disable`)).status).toBe(403)
    expect((await post(lead, `/admin/v1/admins/${other.id}/enable`)).status).toBe(403)
    // An account with a role the lead holds all of is fine
    const ok = await post(lead, '/admin/v1/admins', { name: 'New Helper', username: `${name}_h`, email: `${name}_h@example.com`, role: leadRole })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(ok.body.admin).toMatchObject({ email: `${name}_h@example.com`, emailVerified: false, totpEnrolled: false })
    // and a role they do not hold all of is not
    expect((await post(lead, '/admin/v1/admins', { name: 'New Money', username: `${name}_m`, email: `${name}_m@example.com`, role: 'finance' })).status).toBe(403)
    // The email is unique across admins
    const dup = await post(boss, '/admin/v1/admins', { name: 'Copy', username: `${name}_c`, email: `${name}_h@example.com`, role: 'viewer' })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('CONTACT_IN_USE')
  })

  it('the last active super admin is never disabled or demoted', async () => {
    // Every super admin but one disabled, so the guard is the only thing in the way
    const last = await makeAdmin(SUPER_ADMIN_ROLE)
    await db.update(adminUsers).set({ status: 'disabled' }).where(and(eq(adminUsers.role, SUPER_ADMIN_ROLE), eq(adminUsers.status, 'active'), ne(adminUsers.id, last.id)))
    // Another process acting as a super admin (no live session can be another active super admin here)
    const actor = { id: randomUUID(), role: SUPER_ADMIN_ROLE, permissions: new Set(ADMIN_PERMISSIONS) }
    await expect(admins.setStatus(ctx, actor, last.id, 'disabled')).rejects.toMatchObject({ message: expect.stringMatching(/last active super admin/) })
    await expect(
      admins.changeRole(ctx, actor, last.id, { role: 'viewer', reason: 'demote the last one' }, { ipHash: null, userAgent: null, requestId: 't', route: 't' }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/last active super admin/) })
    const [row] = await db.select().from(adminUsers).where(eq(adminUsers.id, last.id))
    expect(row).toMatchObject({ role: SUPER_ADMIN_ROLE, status: 'active' })
  })
})
