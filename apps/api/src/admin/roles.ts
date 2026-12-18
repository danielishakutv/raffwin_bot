/**
 * Roles in the database (spec 4.2 and 8.4.5): Settings > Roles lists them with
 * their members, and an admin holding roles.manage creates, edits and
 * archives them. The permission catalogue stays code (PERMISSION_CATALOGUE).
 *
 * Guards, all enforced here and in admins.ts, never only in the client:
 *  - super_admin is the system role: never edited, renamed or archived, and
 *    it always holds every permission (permissions.ts);
 *  - a role can be given only permissions the editor holds, and only a super
 *    admin may put roles.manage, admins.manage or integrations.manage on one;
 *  - a role is edited or archived only by someone holding every permission it
 *    has now (or a super admin);
 *  - a role is archived only while no admin account (active or disabled)
 *    holds it; an archived role grants nothing and cannot be assigned;
 *  - assigning a role (create an admin, change one's role) needs every one of
 *    its permissions on the actor, checked again on the database row inside
 *    the roles lock (assertCanAssignLocked); super_admin is assigned by super
 *    admins only.
 * Every write runs under the adminRoles advisory lock, is audited with before
 * and after, raises the security event admin_role_changed, and clears the
 * permission cache so it applies on the next request.
 */
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import {
  PERMISSION_CATALOGUE,
  PERMISSION_GROUPS,
  SUPER_ADMIN_ROLE,
  SUPER_ONLY_PERMISSIONS,
  isAdminPermission,
  roleKeyFromName,
  type AdminPermission,
  type AdminRoleView,
  type RoleBody,
  type RolesResponse,
} from '@raffwin/shared/admin-web'
import type { AppContext, RequestMeta } from '../context'
import { uniqueViolation } from '../db/client'
import { adminRoles, adminUsers, type AdminRoleRow } from '../db/schema'
import { HttpError } from '../lib/http-error'
import { LOCK_KEYS } from '../lib/locks'
import { recordSecurityEvent } from '../lib/security-events'
import type { Tx } from '../services/ledger'
import { appendAudit } from './audit'
import { freshRoleEntry, invalidateRoles, isSuperRole, permissionList, roleEntry, type Permission, type PermissionCaller } from './permissions'

/** Who is acting: their admin id, role key and what that role holds */
export interface RoleActor extends PermissionCaller {
  readonly id: string
}

const PERMISSION_LABEL = new Map<string, string>(PERMISSION_CATALOGUE.map((p) => [p.key, p.label]))
const labelOf = (p: string) => PERMISSION_LABEL.get(p) ?? p

/** Serialises role writes and the "one active super admin must remain" checks */
export async function lockRoles(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEYS.adminRoles})`)
}

/**
 * The permissions an actor may put on a role (create or edit), given what
 * the role held before: anything added must be held by the actor, and the
 * super-only ones need a super admin.
 */
function checkGrant(actor: RoleActor, before: readonly string[], after: readonly AdminPermission[]): void {
  const had = new Set(before)
  const added = after.filter((p) => !had.has(p))
  const superOnly = added.find((p) => SUPER_ONLY_PERMISSIONS.includes(p))
  if (superOnly && !isSuperRole(actor.role)) {
    throw new HttpError('FORBIDDEN', `Only a super admin can give a role "${labelOf(superOnly)}".`, { permissions: 'Super admins only' })
  }
  const missing = added.filter((p) => !actor.permissions.has(p as Permission))
  if (missing.length) {
    throw new HttpError('FORBIDDEN', `You cannot give a role what you cannot do yourself: ${missing.map(labelOf).join(', ')}.`, { permissions: 'Not yours to give' })
  }
}

/**
 * The actor may give this role to an admin: it has a live row, and the actor
 * holds every permission on it; super_admin only from a super admin.
 * Returns the role's name.
 */
export async function assertCanAssign(ctx: Pick<AppContext, 'db' | 'now'>, actor: PermissionCaller, roleKey: string): Promise<string> {
  if (roleKey === SUPER_ADMIN_ROLE) {
    if (!isSuperRole(actor.role)) throw new HttpError('FORBIDDEN', 'Only a super admin can make someone a super admin.', { role: 'Super admins only' })
    return (await roleEntry(ctx, roleKey))?.name ?? 'Super admin'
  }
  const entry = await roleEntry(ctx, roleKey)
  if (!entry) throw new HttpError('INVALID_INPUT', 'There is no such role.', { role: 'No such role' })
  if (!entry.live) throw new HttpError('INVALID_INPUT', `"${entry.name}" is archived and cannot be given to anyone.`, { role: 'Archived' })
  const missing = [...entry.permissions].filter((p) => !actor.permissions.has(p))
  if (missing.length) {
    throw new HttpError('FORBIDDEN', `You cannot give the role "${entry.name}": it can do things you cannot (${missing.map(labelOf).join(', ')}).`, { role: 'Holds more than you' })
  }
  return entry.name
}

/**
 * assertCanAssign again inside the transaction, under lockRoles, on the role
 * as it is in the database now: the first check ran on a cached copy, and a
 * role widened a moment ago on another process must not be handed out by
 * someone who does not hold what it gained (ADM-5). Also refuses a role
 * archived since. super_admin is decided by the actor's role alone.
 */
export async function assertCanAssignLocked(tx: Tx, actor: PermissionCaller, roleKey: string): Promise<void> {
  if (roleKey === SUPER_ADMIN_ROLE) {
    if (!isSuperRole(actor.role)) throw new HttpError('FORBIDDEN', 'Only a super admin can make someone a super admin.', { role: 'Super admins only' })
    return
  }
  const entry = await freshRoleEntry(tx, roleKey)
  if (!entry || !entry.live) throw new HttpError('INVALID_INPUT', 'That role is archived or no longer exists.', { role: 'Not available' })
  const missing = [...entry.permissions].filter((p) => !actor.permissions.has(p))
  if (missing.length) {
    throw new HttpError('FORBIDDEN', `You cannot give the role "${entry.name}": it can do things you cannot (${missing.map(labelOf).join(', ')}).`, { role: 'Holds more than you' })
  }
}

/**
 * What a role holds now, read past the cache inside the caller's transaction:
 * nothing for an archived or missing role, everything for super_admin.
 */
export async function lockedRolePermissions(tx: Tx, roleKey: string): Promise<ReadonlySet<Permission>> {
  if (roleKey === SUPER_ADMIN_ROLE) return new Set(PERMISSION_CATALOGUE.map((p) => p.key as Permission))
  const entry = await freshRoleEntry(tx, roleKey)
  return entry?.live ? entry.permissions : new Set()
}

/**
 * A non-super admin may edit or archive a role only if they hold every
 * permission it has now (carry-forward 9): otherwise someone could strip
 * powers from admins who outrank them, or retire a role they could never
 * have made. checkGrant covers what is being added.
 */
function checkHoldsRole(actor: RoleActor, row: Pick<AdminRoleRow, 'name' | 'permissions'>, what: 'change' | 'archive'): void {
  if (isSuperRole(actor.role)) return
  const missing = row.permissions.filter((p) => isAdminPermission(p) && !actor.permissions.has(p))
  if (missing.length) {
    throw new HttpError('FORBIDDEN', `You cannot ${what} "${row.name}": it can do things you cannot (${missing.map(labelOf).join(', ')}).`, { permissions: 'Holds more than you' })
  }
}

/** Active super admins other than `exceptId`, counted inside the caller's transaction (under lockRoles) */
export async function otherActiveSuperAdmins(tx: Tx, exceptId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(adminUsers)
    .where(and(eq(adminUsers.role, SUPER_ADMIN_ROLE), eq(adminUsers.status, 'active'), sql`${adminUsers.id} <> ${exceptId}`))
  return row?.n ?? 0
}

function toView(row: AdminRoleRow, members: number): AdminRoleView {
  const isSystem = row.key === SUPER_ADMIN_ROLE || row.isSystem
  return {
    key: row.key,
    name: row.name,
    description: row.description,
    // What the checks use: only catalogue keys, and everything for the system role
    permissions: isSystem ? [...PERMISSION_CATALOGUE.map((p) => p.key)] : permissionList(new Set(row.permissions as Permission[])),
    isSystem,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    members,
    updatedAt: row.updatedAt.toISOString(),
  }
}

async function memberCounts(ctx: Pick<AppContext, 'db'>): Promise<Map<string, number>> {
  const rows = await ctx.db.select({ role: adminUsers.role, n: sql<number>`count(*)::int` }).from(adminUsers).groupBy(adminUsers.role)
  return new Map(rows.map((r) => [r.role, r.n]))
}

/** GET /roles: every role with its member count, the catalogue and its groups */
export async function listRoles(ctx: AppContext): Promise<RolesResponse> {
  const rows = await ctx.db.select().from(adminRoles).orderBy(asc(adminRoles.archivedAt), asc(adminRoles.createdAt))
  const counts = await memberCounts(ctx)
  return { roles: rows.map((r) => toView(r, counts.get(r.key) ?? 0)), catalogue: PERMISSION_CATALOGUE, groups: PERMISSION_GROUPS }
}

async function getRole(ctx: AppContext, key: string): Promise<AdminRoleView> {
  const [row] = await ctx.db.select().from(adminRoles).where(eq(adminRoles.key, key))
  if (!row) throw new HttpError('NOT_FOUND', 'No such role.')
  return toView(row, (await memberCounts(ctx)).get(key) ?? 0)
}

function nameTaken(error: unknown): never {
  const c = uniqueViolation(error)
  if (c === 'admin_roles_name_key' || c === 'admin_roles_pkey') {
    throw new HttpError('INVALID_INPUT', 'There is already a role with that name. Choose another.', { name: 'Taken' })
  }
  throw error
}

async function roleEvent(ctx: AppContext, meta: RequestMeta, actorId: string, details: Record<string, unknown>): Promise<void> {
  await recordSecurityEvent(ctx.db, ctx.log, {
    severity: 'high',
    category: 'admin',
    kind: 'admin_role_changed',
    ipHash: meta.ipHash,
    route: meta.route,
    requestId: meta.requestId,
    details: { byAdminId: actorId, ...details },
  })
}

const snapshot = (r: Pick<AdminRoleRow, 'name' | 'description' | 'permissions' | 'archivedAt'>) => ({
  name: r.name,
  description: r.description,
  permissions: [...r.permissions].sort(),
  archivedAt: r.archivedAt?.toISOString() ?? null,
})

/** POST /roles: the key is the slug of the name, fixed from now on */
export async function createRole(ctx: AppContext, actor: RoleActor, body: RoleBody, meta: RequestMeta): Promise<AdminRoleView> {
  const key = roleKeyFromName(body.name)
  if (key === SUPER_ADMIN_ROLE) throw new HttpError('INVALID_INPUT', 'That name belongs to the system role. Choose another.', { name: 'Reserved' })
  checkGrant(actor, [], body.permissions)
  try {
    await ctx.db.transaction(async (tx) => {
      await lockRoles(tx)
      const [row] = await tx
        .insert(adminRoles)
        .values({ key, name: body.name, description: body.description, permissions: permissionList(new Set(body.permissions)), createdByAdminId: actor.id, updatedByAdminId: actor.id })
        .returning()
      if (!row) throw new Error('role insert returned no row')
      await appendAudit(tx, { adminId: actor.id, action: 'role.create', targetType: 'admin_role', targetId: key, after: snapshot(row), ipHash: meta.ipHash })
    })
  } catch (error) {
    nameTaken(error)
  }
  invalidateRoles(ctx)
  await roleEvent(ctx, meta, actor.id, { action: 'create', role: key, permissions: body.permissions })
  return getRole(ctx, key)
}

/** PUT /roles/:key: name, description and permissions; never the system role, never an archived one */
export async function updateRole(ctx: AppContext, actor: RoleActor, key: string, body: RoleBody, meta: RequestMeta): Promise<AdminRoleView> {
  let before: ReturnType<typeof snapshot> | null = null
  let after: ReturnType<typeof snapshot> | null = null
  try {
    await ctx.db.transaction(async (tx) => {
      await lockRoles(tx)
      const [row] = await tx.select().from(adminRoles).where(eq(adminRoles.key, key)).for('update')
      if (!row) throw new HttpError('NOT_FOUND', 'No such role.')
      if (row.key === SUPER_ADMIN_ROLE || row.isSystem) throw new HttpError('FORBIDDEN', 'The super admin role holds everything and cannot be changed.')
      if (row.archivedAt) throw new HttpError('INVALID_INPUT', 'This role is archived and cannot be changed.')
      checkHoldsRole(actor, row, 'change')
      checkGrant(actor, row.permissions, body.permissions)
      const [updated] = await tx
        .update(adminRoles)
        .set({ name: body.name, description: body.description, permissions: permissionList(new Set(body.permissions)), updatedByAdminId: actor.id, updatedAt: sql`now()` })
        .where(eq(adminRoles.key, key))
        .returning()
      if (!updated) throw new Error('role update returned no row')
      before = snapshot(row)
      after = snapshot(updated)
      await appendAudit(tx, { adminId: actor.id, action: 'role.update', targetType: 'admin_role', targetId: key, before, after, ipHash: meta.ipHash })
    })
  } catch (error) {
    nameTaken(error)
  }
  invalidateRoles(ctx)
  await roleEvent(ctx, meta, actor.id, { action: 'update', role: key, before, after })
  return getRole(ctx, key)
}

/** POST /roles/:key/archive: refused while any admin account holds it */
export async function archiveRole(ctx: AppContext, actor: RoleActor, key: string, reason: string, meta: RequestMeta): Promise<AdminRoleView> {
  await ctx.db.transaction(async (tx) => {
    // Taken first, so no admin can be given this role between the count and the archive
    await lockRoles(tx)
    const [row] = await tx.select().from(adminRoles).where(eq(adminRoles.key, key)).for('update')
    if (!row) throw new HttpError('NOT_FOUND', 'No such role.')
    if (row.key === SUPER_ADMIN_ROLE || row.isSystem) throw new HttpError('FORBIDDEN', 'The super admin role cannot be archived.')
    if (row.archivedAt) throw new HttpError('INVALID_INPUT', 'This role is already archived.')
    checkHoldsRole(actor, row, 'archive')
    const [held] = await tx.select({ n: sql<number>`count(*)::int` }).from(adminUsers).where(eq(adminUsers.role, key))
    const n = held?.n ?? 0
    if (n > 0) {
      throw new HttpError('INVALID_INPUT', `${n} admin ${n === 1 ? 'account holds' : 'accounts hold'} "${row.name}". Give ${n === 1 ? 'it' : 'them'} another role first.`)
    }
    const [archived] = await tx
      .update(adminRoles)
      .set({ archivedAt: new Date(ctx.now()), updatedByAdminId: actor.id, updatedAt: sql`now()` })
      .where(and(eq(adminRoles.key, key), isNull(adminRoles.archivedAt)))
      .returning()
    await appendAudit(tx, { adminId: actor.id, action: 'role.archive', targetType: 'admin_role', targetId: key, before: snapshot(row), after: { ...(archived ? snapshot(archived) : {}), reason }, ipHash: meta.ipHash })
  })
  invalidateRoles(ctx)
  await roleEvent(ctx, meta, actor.id, { action: 'archive', role: key, reason })
  return getRole(ctx, key)
}
