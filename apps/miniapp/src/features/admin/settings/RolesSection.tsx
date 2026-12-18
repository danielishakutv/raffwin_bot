/**
 * Settings > Roles (spec 4.2, 8.4.5): every role with what it may do, and an
 * editor with the permissions grouped and described. The server holds every
 * guard; the editor shows the same rules before Save so nobody meets them
 * only as a refusal: super admin is never edited, super-only permissions and
 * permissions the editor does not hold themselves cannot be given, and a role
 * someone holds cannot be archived.
 */
import { useMemo, useState } from 'react'
import { Archive, Pencil, Plus, RefreshCw } from 'lucide-react'
import type { AdminMe } from '@raffwin/shared/admin-types'
import {
  PERMISSION_CATALOGUE,
  PERMISSION_GROUPS,
  SUPER_ADMIN_ROLE,
  SUPER_ONLY_PERMISSIONS,
  roleBody,
  roleKeyFromName,
  type AdminPermission,
  type AdminRoleView,
  type RolesResponse,
} from '@raffwin/shared/admin-web'
import { roles as api, PATHS } from '../api'
import { askText } from '../ask'
import { problemsOf, useAction, useLoad, when } from '../hooks'
import { Badge, Button, Card, Check, Empty, Err, Field, Loading, Notice, TextArea, TextInput } from '../ui'

const LABEL = new Map<string, string>(PERMISSION_CATALOGUE.map((p) => [p.key, p.label]))

export function RolesSection({ me }: { me: AdminMe }) {
  const { data, error, reload, busy } = useLoad<RolesResponse>(PATHS.roles)
  const [editing, setEditing] = useState<AdminRoleView | 'new' | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const archive = useAction()
  const [showArchived, setShowArchived] = useState(false)

  const doArchive = async (role: AdminRoleView) => {
    setDone(null)
    const reason = await askText(`Archive "${role.name}"? Nobody can be given it afterwards. Say why.`, { confirm: 'Archive', danger: true, placeholder: 'At least 5 characters' })
    if (!reason) return
    const r = await archive.run(() => api.archive(role.key, reason))
    if (r) {
      setDone(`"${role.name}" is archived.`)
      reload()
    }
  }

  if (editing) {
    return (
      <RoleEditor
        me={me}
        role={editing === 'new' ? null : editing}
        taken={(data?.roles ?? []).map((r) => r.key)}
        onClose={(message) => {
          setEditing(null)
          if (message) {
            setDone(message)
            reload()
          }
        }}
      />
    )
  }

  const live = (data?.roles ?? []).filter((r) => !r.archivedAt)
  const archived = (data?.roles ?? []).filter((r) => r.archivedAt)
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[12.5px] leading-snug text-neutral-600">
          A role is a named set of permissions. Change a role and everyone holding it changes with it, within ten seconds.
        </p>
        <Button size="sm" icon={<RefreshCw size={14} className={busy ? 'animate-spin' : undefined} />} onClick={reload}>
          Refresh
        </Button>
        <Button size="sm" variant="solid" icon={<Plus size={14} />} onClick={() => setEditing('new')}>
          New role
        </Button>
      </div>
      <Err message={error ?? archive.error} />
      {done && (
        <Notice tone="success" className="mb-3" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      {!data ? (
        <Loading rows={4} />
      ) : live.length === 0 ? (
        <Empty title="No roles yet" />
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {live.map((r) => (
            <RoleCard key={r.key} role={r} me={me} onEdit={() => setEditing(r)} onArchive={() => void doArchive(r)} busy={archive.busy} />
          ))}
        </div>
      )}
      {archived.length > 0 && (
        <div className="mt-4">
          <Button size="sm" variant="ghost" onClick={() => setShowArchived((v) => !v)}>
            {showArchived ? 'Hide' : 'Show'} archived roles ({archived.length})
          </Button>
          {showArchived && (
            <div className="mt-2 grid gap-3 lg:grid-cols-2">
              {archived.map((r) => (
                <RoleCard key={r.key} role={r} me={me} busy={false} />
              ))}
            </div>
          )}
        </div>
      )}
    </>
  )
}

/** Why this admin cannot give these permissions, or null when they can */
function beyondMe(me: AdminMe, permissions: readonly string[]): string | null {
  if (me.role === SUPER_ADMIN_ROLE) return null
  const mine = new Set(me.permissions as readonly string[])
  const missing = permissions.filter((p) => !mine.has(p))
  return missing.length ? `It can do things you cannot: ${missing.map((p) => LABEL.get(p) ?? p).join(', ')}.` : null
}

function RoleCard({ role, me, onEdit, onArchive, busy }: { role: AdminRoleView; me: AdminMe; onEdit?: () => void; onArchive?: () => void; busy: boolean }) {
  const byGroup = PERMISSION_GROUPS.map((g) => ({ group: g, keys: role.permissions.filter((p) => PERMISSION_CATALOGUE.find((c) => c.key === p)?.group === g) })).filter((g) => g.keys.length)
  const blocked = beyondMe(me, role.permissions)
  return (
    <Card
      className={role.archivedAt ? 'opacity-70' : undefined}
      title={
        <span className="flex flex-wrap items-center gap-2">
          {role.name}
          {role.isSystem && <Badge tone="solid">System</Badge>}
          {role.archivedAt && <Badge tone="dashed">Archived {when(role.archivedAt)}</Badge>}
        </span>
      }
      subtitle={`${role.members} admin ${role.members === 1 ? 'account' : 'accounts'} · ${role.permissions.length} permissions`}
      actions={
        !role.isSystem && !role.archivedAt && onEdit ? (
          <>
            <Button size="sm" icon={<Pencil size={13} />} onClick={onEdit}>
              Edit
            </Button>
            <Button size="sm" variant="ghost" icon={<Archive size={13} />} busy={busy} disabled={role.members > 0} onClick={onArchive}>
              Archive
            </Button>
          </>
        ) : undefined
      }
    >
      {role.description && <p className="mb-2 text-[13px] leading-snug text-neutral-700">{role.description}</p>}
      {role.isSystem ? (
        <p className="text-[12.5px] text-neutral-600">Everything, always. This role cannot be edited, renamed or archived.</p>
      ) : (
        <ul className="grid gap-1 text-[12.5px]">
          {byGroup.map((g) => (
            <li key={g.group}>
              <span className="font-semibold">{g.group}:</span> {g.keys.map((k) => LABEL.get(k) ?? k).join(', ')}
            </li>
          ))}
          {byGroup.length === 0 && <li className="text-neutral-500">No permissions: someone with this role can only sign in.</li>}
        </ul>
      )}
      {!role.isSystem && !role.archivedAt && role.members > 0 && (
        <p className="mt-2 text-[11.5px] text-neutral-500">To archive it, give its {role.members === 1 ? 'admin' : 'admins'} another role first (Team tab).</p>
      )}
      {!role.isSystem && !role.archivedAt && blocked && <p className="mt-2 text-[11.5px] text-neutral-500">{blocked} You can still take permissions away.</p>}
    </Card>
  )
}

function RoleEditor({ me, role, taken, onClose }: { me: AdminMe; role: AdminRoleView | null; taken: string[]; onClose: (message?: string) => void }) {
  const [name, setName] = useState(role?.name ?? '')
  const [description, setDescription] = useState(role?.description ?? '')
  const [picked, setPicked] = useState<Set<AdminPermission>>(() => new Set(role?.permissions ?? []))
  const [tried, setTried] = useState(false)
  const save = useAction()
  const isSuper = me.role === SUPER_ADMIN_ROLE
  const mine = useMemo(() => new Set(me.permissions as readonly string[]), [me.permissions])
  const had = useMemo(() => new Set<string>(role?.permissions ?? []), [role])

  /** Why this box cannot be ticked by this admin (only matters when it would be newly added) */
  const lockOf = (key: AdminPermission): string | null => {
    if (had.has(key)) return null
    if (SUPER_ONLY_PERMISSIONS.includes(key) && !isSuper) return 'Only a super admin can give this.'
    if (!isSuper && !mine.has(key)) return 'You cannot give what you cannot do yourself.'
    return null
  }

  const parsed = roleBody.safeParse({ name, description, permissions: [...picked] })
  const problems: Record<string, string> = parsed.success ? {} : problemsOf(parsed.error.issues)
  const key = roleKeyFromName(name)
  if (!role && key && taken.includes(key) && !problems.name) problems.name = 'There is already a role with that name. Choose another.'
  if (!role && key === SUPER_ADMIN_ROLE) problems.name = 'That name belongs to the system role. Choose another.'

  const submit = async () => {
    setTried(true)
    if (!parsed.success || problems.name) return
    const r = await save.run(() => (role ? api.update(role.key, parsed.data) : api.create(parsed.data)))
    if (r) onClose(role ? `"${r.name}" is saved. Everyone holding it has the new permissions within ten seconds.` : `"${r.name}" is created. Give it to an admin on the Team tab.`)
  }

  const toggle = (k: AdminPermission, on: boolean) => {
    const next = new Set(picked)
    if (on) next.add(k)
    else next.delete(k)
    setPicked(next)
  }

  return (
    <Card title={role ? `Edit "${role.name}"` : 'New role'} subtitle={role ? `${role.members} admin ${role.members === 1 ? 'account holds' : 'accounts hold'} it. The key (${role.key}) never changes.` : key ? `Its key will be ${key}.` : undefined}>
      <form
        className="grid gap-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" error={tried ? problems.name : undefined}>
            <TextInput value={name} maxLength={40} onChange={(e) => setName(e.target.value)} invalid={tried && !!problems.name} />
          </Field>
          <Field label="What it is for (optional)" error={tried ? problems.description : undefined}>
            <TextArea rows={2} maxLength={200} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </div>
        {PERMISSION_GROUPS.map((group) => (
          <fieldset key={group} className="grid gap-2 rounded-lg border border-black/15 p-3">
            <legend className="px-1 text-[12px] font-bold uppercase tracking-[0.08em] text-neutral-600">{group}</legend>
            {PERMISSION_CATALOGUE.filter((p) => p.group === group).map((p) => {
              const lock = lockOf(p.key)
              const on = picked.has(p.key)
              return (
                <Check key={p.key} checked={on} disabled={!!lock && !on} onChange={(v) => toggle(p.key, v)}>
                  <span className="font-semibold">{p.label}</span>
                  {'superOnly' in p && p.superOnly && <Badge tone="muted" className="ml-1.5">Super admin only</Badge>}
                  <span className="block text-[12px] text-neutral-600">{p.description}</span>
                  {lock && !on && <span className="block text-[11.5px] font-semibold text-neutral-500">{lock}</span>}
                </Check>
              )
            })}
          </fieldset>
        ))}
        {tried && problems.permissions && <Notice tone="error">{problems.permissions}</Notice>}
        <Err message={save.error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="solid" busy={save.busy}>
            {role ? 'Save role' : 'Create role'}
          </Button>
          <Button variant="ghost" onClick={() => onClose()}>
            Cancel
          </Button>
          <span className="self-center text-[12px] text-neutral-500">{picked.size} permissions picked</span>
        </div>
      </form>
    </Card>
  )
}
