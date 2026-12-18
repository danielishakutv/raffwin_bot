/**
 * Role -> permissions. Checked on every admin route. Sensitive changes are
 * only ever *requested* by a permission here and executed when a second
 * admin approves (approvals.ts).
 *
 * The catalogue (key, label, group, description) is PERMISSION_CATALOGUE in
 * @raffwin/shared/admin-web, spec 4.2 and 8.4.6. A caller is checked with
 * can(caller, permission), where the caller carries its role key and the
 * set that role holds. rolePermissions is the one place that set comes
 * from: today the five built-in roles as migration 0028 seeded them
 * (DEFAULT_ROLES); the roles package makes it read admin_roles (cached),
 * which is why it is async already. super_admin always holds everything.
 */
import { ADMIN_PERMISSIONS, DEFAULT_ROLES, SUPER_ADMIN_ROLE, type AdminPermission } from '@raffwin/shared/admin-web'
import type { AppContext } from '../context'
import type { AdminRole } from '../db/schema'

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

/**
 * The five built-in roles. Any other role key (one made in Settings > Roles)
 * holds no permission at all until the roles package reads admin_roles,
 * which fails closed.
 */
const BUILT_IN: ReadonlyMap<string, ReadonlySet<Permission>> = new Map(DEFAULT_ROLES.map((r) => [r.key, new Set(r.permissions)]))

/** The permissions a role holds now */
export async function rolePermissions(_ctx: Pick<AppContext, 'db'>, role: AdminRole): Promise<ReadonlySet<Permission>> {
  if (role === SUPER_ADMIN_ROLE) return ALL
  return BUILT_IN.get(role) ?? NONE
}

/** A caller for an admin row loaded outside a request (approvals, workers) */
export async function callerForRole(ctx: Pick<AppContext, 'db'>, role: AdminRole): Promise<PermissionCaller> {
  return { role, permissions: await rolePermissions(ctx, role) }
}

export function can(caller: PermissionCaller, permission: Permission): boolean {
  return caller.permissions.has(permission)
}

/** A permission set as a list, in catalogue order (AdminMe.permissions) */
export function permissionList(permissions: ReadonlySet<Permission>): Permission[] {
  return PERMISSIONS.filter((p) => permissions.has(p))
}
