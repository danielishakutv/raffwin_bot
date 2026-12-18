/**
 * The roles an admin can pick from when adding an admin or changing a role,
 * and why one may not be given (the same rules the server applies, shown
 * before Save so they are never met only as a refusal).
 */
import type { AdminMe } from '@raffwin/shared/admin-types'
import { DEFAULT_ROLES, SUPER_ADMIN_ROLE, type RolesResponse } from '@raffwin/shared/admin-web'
import { PATHS } from './api'
import { useLoad } from './hooks'

export type RoleOption = { key: string; name: string; permissions: readonly string[] }

/** The live list when this admin may read it (roles.manage), else the five seeded roles */
export function useRoleOptions(me: AdminMe): { options: RoleOption[]; live: boolean } {
  const canRead = me.permissions.includes('roles.manage')
  const { data } = useLoad<RolesResponse>(canRead ? PATHS.roles : null)
  if (data) return { options: data.roles.filter((r) => !r.archivedAt).map((r) => ({ key: r.key, name: r.name, permissions: r.permissions })), live: true }
  return { options: DEFAULT_ROLES.map((r) => ({ key: r.key, name: r.name, permissions: r.permissions })), live: false }
}

/** Why `me` cannot give this role, or null */
export function cannotGive(me: AdminMe, role: RoleOption): string | null {
  if (me.role === SUPER_ADMIN_ROLE) return null
  if (role.key === SUPER_ADMIN_ROLE) return 'Only a super admin can make someone a super admin.'
  return role.permissions.some((p) => !me.permissions.includes(p)) ? 'It can do things you cannot.' : null
}
