/**
 * Admins (admins.manage): who can open this screen, and with which role.
 * New admins need an email (their second step and password resets go there).
 * Changing a role takes a reason and is refused, here and on the server, for
 * your own account, for a role that can do more than you, and (unless you are
 * a super admin) for a super admin.
 */
import { useState } from 'react'
import type { AdminMe } from '@raffwin/shared/admin-types'
import { SUPER_ADMIN_ROLE, adminCreateBody, type AdminAccountView } from '@raffwin/shared/admin-web'
import { adminCall } from '../adminSession'
import { roles as rolesApi, PATHS } from '../api'
import { cannotGive, useRoleOptions } from '../roleOptions'
import { askConfirm, askText } from '../ask'
import { problemsOf, useAction, useLoad, when } from '../hooks'
import { ShownOnce } from '../secrets'
import { Badge, Button, Card, Err, Field, Loading, Notice, Select, TabHeading, TextInput } from '../ui'

export function AdminsTab({ me }: { me: AdminMe }) {
  const { data, error, reload } = useLoad<AdminAccountView[]>(PATHS.admins)
  const { options, live } = useRoleOptions(me)
  const action = useAction()
  const blank = { name: '', username: '', email: '', telegramUsername: '', role: 'viewer' }
  const [form, setForm] = useState(blank)
  const [tried, setTried] = useState(false)
  const [secret, setSecret] = useState<{ who: string; password: string } | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const parsed = adminCreateBody.safeParse({ ...form, telegramUsername: form.telegramUsername.trim() || undefined })
  const problems: Record<string, string | undefined> = parsed.success ? {} : problemsOf(parsed.error.issues)
  const pickedRole = options.find((o) => o.key === form.role)
  if (pickedRole && cannotGive(me, pickedRole)) problems.role = cannotGive(me, pickedRole) ?? undefined
  const err = (k: string) => (tried ? problems[k] : undefined)

  const create = async () => {
    setTried(true)
    setDone(null)
    if (!parsed.success || problems.role) return
    const r = await action.run(() => adminCall<{ admin: AdminAccountView; password: string }>('POST', '/admins', parsed.data))
    if (r) {
      setSecret({ who: r.admin.name, password: r.password })
      setForm(blank)
      setTried(false)
      reload()
    }
  }

  const changeRole = async (a: AdminAccountView, role: string) => {
    setDone(null)
    const target = options.find((o) => o.key === role)
    const reason = await askText(`Give ${a.name} the role "${target?.name ?? role}"? They get exactly what it allows from their next request. Say why.`, {
      confirm: 'Change role',
      placeholder: 'At least 5 characters',
    })
    if (!reason) return
    const r = await action.run(() => rolesApi.assign(a.id, role, reason))
    if (r) {
      setDone(`${a.name} is now ${r.roleName}.`)
      reload()
    }
  }

  return (
    <>
      <TabHeading title="Admins" sub="Who can open this screen, and what they can do." />
      <Err message={error ?? action.error} />
      {done && (
        <Notice tone="success" className="mb-4" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      {secret && (
        <ShownOnce title={`Password for ${secret.who}`} value={secret.password} onDone={() => setSecret(null)} doneLabel="I have passed it on">
          Shown once. Give it to them in person or over a trusted channel; it cannot be shown again. At their first sign-in they set up an authenticator app or get a code by email.
        </ShownOnce>
      )}
      <div className="grid gap-4 xl:grid-cols-[360px_minmax(0,1fr)]">
        <Card title="Add an admin" className="h-max">
          <form
            className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1"
            noValidate
            onSubmit={(e) => {
              e.preventDefault()
              void create()
            }}
          >
            <Field label="Full name" error={err('name')}>
              <TextInput autoCapitalize="words" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Admin username" error={err('username')} hint="3 to 32 of a-z, 0-9, dot and underscore.">
              <TextInput autoCapitalize="off" spellCheck={false} value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
            </Field>
            <Field label="Email" error={err('email')} hint="Sign-in codes and password resets go here.">
              <TextInput type="email" inputMode="email" autoCapitalize="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </Field>
            <Field label="Telegram username (optional)" error={err('telegramUsername')} hint="Only if they should be able to get a sign-in code from the old bot.">
              <TextInput autoCapitalize="off" spellCheck={false} value={form.telegramUsername} onChange={(e) => setForm({ ...form, telegramUsername: e.target.value })} />
            </Field>
            <Field label="Role" error={err('role')} hint={live ? undefined : 'Showing the built-in roles. Roles made in Settings show here for an admin who can manage roles.'}>
              <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                {options.map((r) => (
                  <option key={r.key} value={r.key} disabled={!!cannotGive(me, r)}>
                    {r.name}
                    {cannotGive(me, r) ? ' (not yours to give)' : ''}
                  </option>
                ))}
              </Select>
            </Field>
            <Button type="submit" variant="solid" className="mt-1 w-full sm:col-span-2 xl:col-span-1" busy={action.busy}>
              Add admin
            </Button>
          </form>
        </Card>

        <div className="grid content-start gap-3 md:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
          {!data ? (
            <Loading />
          ) : (
            data.map((a) => {
              const self = a.id === me.id
              const superTarget = a.role === SUPER_ADMIN_ROLE && me.role !== SUPER_ADMIN_ROLE
              const roleLock = self ? 'You cannot change your own role.' : superTarget ? 'Only a super admin can change a super admin.' : null
              return (
                <Card
                  key={a.id}
                  title={
                    <span className="flex flex-wrap items-center gap-2">
                      {a.name} {self && <Badge tone="muted">You</Badge>}
                      <Badge tone={a.status === 'active' ? 'outline' : 'solid'}>{a.status === 'active' ? 'Active' : 'Disabled'}</Badge>
                      {a.atRisk && <Badge tone="solid">At risk</Badge>}
                    </span>
                  }
                  subtitle={a.roleName}
                >
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12.5px]">
                    <dt className="text-neutral-500">Username</dt>
                    <dd className="truncate font-semibold">{a.username ?? '-'}</dd>
                    <dt className="text-neutral-500">Email</dt>
                    <dd className="truncate font-semibold">
                      {a.email ?? 'None yet'} {a.email && (a.emailVerified ? '(verified)' : '(not verified)')}
                    </dd>
                    <dt className="text-neutral-500">Authenticator</dt>
                    <dd className="font-semibold">{a.totpEnrolled ? 'Set up' : 'Not set up'}</dd>
                    {a.telegramUsername && (
                      <>
                        <dt className="text-neutral-500">Telegram</dt>
                        <dd className="truncate font-semibold">
                          @{a.telegramUsername} {a.telegramBound ? '(bound)' : '(not used yet)'}
                        </dd>
                      </>
                    )}
                    <dt className="text-neutral-500">Last sign-in</dt>
                    <dd className="font-semibold">{when(a.lastLoginAt)}</dd>
                  </dl>
                  <Field className="mt-3" label="Role" hint={roleLock ?? undefined}>
                    <Select value={a.role} disabled={!!roleLock || action.busy} onChange={(e) => void changeRole(a, e.target.value)}>
                      {!options.some((o) => o.key === a.role) && <option value={a.role}>{a.roleName}</option>}
                      {options.map((r) => (
                        <option key={r.key} value={r.key} disabled={r.key !== a.role && !!cannotGive(me, r)}>
                          {r.name}
                          {r.key !== a.role && cannotGive(me, r) ? ' (not yours to give)' : ''}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      disabled={action.busy || superTarget}
                      onClick={async () => {
                        if (!(await askConfirm(`Reset the password for ${a.name}? Their current one stops working.`, 'Reset', true))) return
                        void action.run(() => adminCall<{ password: string }>('POST', `/admins/${a.id}/reset-password`)).then((r) => r && setSecret({ who: a.name, password: r.password }))
                      }}
                    >
                      Reset password
                    </Button>
                    {!self && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={action.busy || superTarget}
                        onClick={async () => {
                          if (a.status === 'active' && !(await askConfirm(`Disable ${a.name}? They are signed out and cannot sign in.`, 'Disable', true))) return
                          void action.run(() => adminCall('POST', `/admins/${a.id}/${a.status === 'active' ? 'disable' : 'enable'}`)).then(reload)
                        }}
                      >
                        {a.status === 'active' ? 'Disable' : 'Enable'}
                      </Button>
                    )}
                  </div>
                </Card>
              )
            })
          )}
        </div>
      </div>
    </>
  )
}
