/**
 * Role -> permissions. Checked on every admin route. Sensitive changes are
 * only ever *requested* by a permission here and executed when a second
 * admin approves (approvals.ts).
 *
 * The catalogue (key, label, group, description) is PERMISSION_CATALOGUE in
 * @raffwin/shared/admin-web, spec 4.2 and 8.4.5. Roles live in the database
 * (admin_roles, seeded with the five built-in roles by migration 0028) and are
 * edited in Settings > Roles (admin/roles.ts). A caller is checked with
 * can(caller, permission), where the caller carries its role key and the set
 * that role holds.
 *
 * rolePermissions is the one place that set comes from. It reads every role
 * in one query and keeps the result for 10 seconds per database handle; a role
 * write on this process clears it at once (invalidateRoles), and another
 * process sees the change within those 10 seconds.
 *
 * Fail closed: a role key with no live row (never created, or archived) holds
 * nothing, and a stored permission the code no longer knows is ignored.
 * super_admin is the system role and always holds every permission, whatever
 * its row says.
 */
import { asc, eq } from 'drizzle-orm'
import { ADMIN_PERMISSIONS, SUPER_ADMIN_ROLE, isAdminPermission, type AdminPermission } from '@raffwin/shared/admin-web'
import type { AppContext } from '../context'
import type { Db } from '../db/client'
import { adminRoles, type AdminRole, type AdminRoleRow } from '../db/schema'

export type Permission = AdminPermission

/** Every permission, in catalogue order */
export const PERMISSIONS: readonly Permission[] = ADMIN_PERMISSIONS

/** Who is asking: an admin's role key and the permissions that role holds */
export interface PermissionCaller {
  readonly role: AdminRole
  readonly permissions: ReadonlySet<Permission>
}

const ALL: ReadonlySet<Permission> = new Set(PERMISSIONS)
const NONE: ReadonlySet<Permission> = new Set()

/** How long one read of admin_roles is reused (spec 4.2) */
export const ROLES_CACHE_MS = 10_000

/** One role as the permission checks see it */
export interface RoleEntry {
  key: string
  name: string
  /** Only keys the catalogue knows; every permission for super_admin */
  permissions: ReadonlySet<Permission>
  /** Has a row that is not archived */
  live: boolean
  row: AdminRoleRow
}

const cache = new WeakMap<Db, { at: number; value: Promise<Map<string, RoleEntry>> }>()

function toEntry(row: AdminRoleRow): RoleEntry {
  const isSuper = row.key === SUPER_ADMIN_ROLE
  return {
    key: row.key,
    name: row.name,
    permissions: isSuper ? ALL : new Set(row.permissions.filter(isAdminPermission)),
    live: row.archivedAt === null,
    row,
  }
}

async function loadRoles(db: Db): Promise<Map<string, RoleEntry>> {
  const rows = await db.select().from(adminRoles).orderBy(asc(adminRoles.createdAt))
  return new Map(rows.map((r) => [r.key, toEntry(r)]))
}

/**
 * Every role, keyed by role key, at most ROLES_CACHE_MS old. A failed read is
 * not kept, so the next request tries again instead of serving an error for
 * ten seconds.
 */
export function allRoles(ctx: Pick<AppContext, 'db' | 'now'>): Promise<Map<string, RoleEntry>> {
  const now = ctx.now()
  const hit = cache.get(ctx.db)
  if (hit && now - hit.at < ROLES_CACHE_MS && now >= hit.at) return hit.value
  const value = loadRoles(ctx.db)
  cache.set(ctx.db, { at: now, value })
  value.catch(() => {
    // Forget the failed read so the next call goes to the database again; the caller still gets the rejection
    if (cache.get(ctx.db)?.value === value) cache.delete(ctx.db)
  })
  return value
}

/** After any write to admin_roles or to an admin's role: the next check reads the database */
export function invalidateRoles(ctx: Pick<AppContext, 'db'>): void {
  cache.delete(ctx.db)
}

/**
 * One role read now from the database, past the cache: for the checks that
 * decide what an actor may hand out or touch, run inside the transaction under
 * the roles lock, so another process's role edit of a moment ago is seen
 * (the 10 s cache is per process, ADM-5).
 */
export async function freshRoleEntry(db: Pick<Db, 'select'>, role: AdminRole): Promise<RoleEntry | null> {
  const [row] = await db.select().from(adminRoles).where(eq(adminRoles.key, role))
  return row ? toEntry(row) : null
}

/** The role's row as the checks see it, or null when the key has no row at all */
export async function roleEntry(ctx: Pick<AppContext, 'db' | 'now'>, role: AdminRole): Promise<RoleEntry | null> {
  return (await allRoles(ctx)).get(role) ?? null
}

/** The permissions a role holds now: none without a live row; super_admin always everything */
export async function rolePermissions(ctx: Pick<AppContext, 'db'> & Partial<Pick<AppContext, 'now'>>, role: AdminRole): Promise<ReadonlySet<Permission>> {
  if (role === SUPER_ADMIN_ROLE) return ALL
  const entry = await roleEntry({ db: ctx.db, now: ctx.now ?? Date.now }, role)
  return entry?.live ? entry.permissions : NONE
}

/** The role's name as it reads now; the key itself when it has no row */
export async function roleName(ctx: Pick<AppContext, 'db' | 'now'>, role: AdminRole): Promise<string> {
  return (await roleEntry(ctx, role))?.name ?? role
}

/** A caller for an admin row loaded outside a request (approvals, workers) */
export async function callerForRole(ctx: Pick<AppContext, 'db'> & Partial<Pick<AppContext, 'now'>>, role: AdminRole): Promise<PermissionCaller> {
  return { role, permissions: await rolePermissions(ctx, role) }
}

/** The system role: every permission, and the only one that may touch super admin accounts */
export function isSuperRole(role: AdminRole): boolean {
  return role === SUPER_ADMIN_ROLE
}

export function can(caller: PermissionCaller, permission: Permission): boolean {
  return caller.permissions.has(permission)
}

/** A permission set as a list, in catalogue order (AdminMe.permissions) */
export function permissionList(permissions: ReadonlySet<Permission>): Permission[] {
  return PERMISSIONS.filter((p) => permissions.has(p))
}
