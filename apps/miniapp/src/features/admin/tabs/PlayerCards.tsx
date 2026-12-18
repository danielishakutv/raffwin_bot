/**
 * Player detail cards for engagement, delivery, feature switches and the
 * messages sent to a player (PlayersTab). Each card reads straight from
 * AdminUserDetail.
 */
import { useState } from 'react'
import type { AdminFeatureOverride, AdminMe, AdminNotification, AdminUserDetail, AdminUserFeature } from '@raffwin/shared/admin-types'
import { adminCreateBody } from '@raffwin/shared/admin-web'
import { CHANNEL_LABELS } from '@raffwin/shared/messaging'
import { ApiError } from '@/api/errors'
import { adminCall, useAdminSession } from '../adminSession'
import { cannotGive, useRoleOptions } from '../roleOptions'
import { ShownOnce } from '../secrets'
import { askConfirm, askText } from '../ask'
import { plainText, problemsOf, relative, useAction, when } from '../hooks'
import { Badge, Button, Card, Err, Field, KeyValues, Notice, Select, TextInput } from '../ui'

export function PlayerEngagement({ d }: { d: AdminUserDetail }) {
  const e = d.engagement
  return (
    <Card title="Engagement" subtitle="Reminders, come-back offers and the daily streak.">
      <KeyValues
        rows={[
          ['Last opened the app', d.user.lastSeenAt ? `${when(d.user.lastSeenAt)} (${relative(d.user.lastSeenAt)})` : 'never'],
          ['Reminders', e.remindersOn ? 'on' : <Badge tone="outline">turned off by the player</Badge>],
          ['Next reminder', e.nextReminderAt ? `${when(e.nextReminderAt)} (${relative(e.nextReminderAt)})` : e.remindersOn ? 'none planned until they open the app' : '-'],
          ['Reminders since last open', String(e.remindersSinceLastOpen)],
          ['Last reminder', when(e.lastReminderAt)],
          ['Blocked the Telegram bot', e.botBlockedAt ? <Badge tone="solid">since {when(e.botBlockedAt)}</Badge> : 'no'],
          ['Streak', `${e.streak.current} now · best ${e.streak.best}${e.streak.lastClaimedDay ? ` · last claimed ${e.streak.lastClaimedDay}` : ''}`],
        ]}
      />
      <p className="mt-4 text-[12px] font-bold uppercase tracking-[0.08em] text-neutral-600">Come-back offers</p>
      {e.comebackOffers.length === 0 ? (
        <p className="mt-1 text-[13px] text-neutral-600">None offered yet.</p>
      ) : (
        <ul className="mt-1 divide-y divide-black/10 text-[12.5px]">
          {e.comebackOffers.map((o) => (
            <li key={o.offeredAt} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2">
              <span className="font-semibold">
                {o.raffs} Raff{o.raffs === 1 ? '' : 's'} offered {when(o.offeredAt)}
              </span>
              <span className="ml-auto">
                {o.claimedAt ? (
                  <Badge tone="solid">claimed {when(o.claimedAt)}</Badge>
                ) : new Date(o.expiresAt).getTime() < Date.now() ? (
                  <Badge tone="muted">expired</Badge>
                ) : (
                  <Badge tone="outline">open until {when(o.expiresAt)}</Badge>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

export function PlayerDelivery({ d }: { d: AdminUserDetail }) {
  return (
    <Card title="Delivery" subtitle="Where a physical prize goes: the courier calls the phone above.">
      {d.delivery ? (
        <KeyValues
          rows={[
            ['State', d.delivery.state],
            ['City', d.delivery.city],
            ['Motor park', d.delivery.motorPark, 'strong'],
          ]}
        />
      ) : (
        <p className="text-[13px] text-neutral-600">No delivery details yet: the player has not completed verification (KYC).</p>
      )}
    </Card>
  )
}

const GONE = 'That override is already gone. The list has been refreshed.'

export function PlayerFeatures({ d, canManage, onChanged }: { d: AdminUserDetail; canManage: boolean; onChanged: () => void }) {
  const action = useAction()
  const [done, setDone] = useState<string | null>(null)
  const who = d.user.username ? `@${d.user.username}` : (d.user.fullName ?? 'this player')

  const force = async (f: AdminUserFeature, enabled: boolean) => {
    const note = await askText(`${enabled ? 'Turn on' : 'Turn off'} "${f.name}" for ${who} only. Why? (recorded)`, { confirm: enabled ? 'Turn on for them' : 'Turn off for them' })
    if (!note) return
    const r = await action.run(() =>
      adminCall<AdminFeatureOverride>('POST', `/features/${f.key}/overrides`, { user: d.user.id, enabled, note, notify: false }),
    )
    if (r) {
      setDone(`"${f.name}" is now ${enabled ? 'on' : 'off'} for ${who}, whatever the switch for everyone says.`)
      onChanged()
    }
  }

  const clear = async (f: AdminUserFeature) => {
    const reason = await askText(`Remove ${who}'s own setting for "${f.name}"? They follow the switch for everyone (${f.global ? 'on' : 'off'}) again. Why?`, {
      confirm: 'Remove override',
    })
    if (!reason) return
    const r = await action.run(async () => {
      if (!f.overrideId) throw new Error(GONE)
      try {
        await adminCall('POST', `/features/overrides/${f.overrideId}/clear`, { reason })
      } catch (error) {
        // Another admin cleared it first: say so, and the refresh below shows the current state
        if (error instanceof ApiError && error.code === 'NOT_FOUND') throw new Error(GONE)
        throw error
      }
      return true
    })
    if (r) setDone(`${who} follows the switch for everyone for "${f.name}" again.`)
    onChanged()
  }

  return (
    <Card title="Features" subtitle="The switch for everyone, this player's own override, and what applies.">
      <Err message={action.error} />
      {done && (
        <Notice tone="success" className="mb-2" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      <ul className="divide-y divide-black/10">
        {d.features.map((f) => (
          <li key={f.key} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5 text-[13px]">
            <span className="min-w-0 flex-1">
              <span className="block font-semibold">{f.name}</span>
              <span className="block text-[11.5px] text-neutral-500">
                Everyone: {f.global ? 'on' : 'off'} · Override: {f.override === null ? 'none' : f.override ? 'on' : 'off'}
              </span>
            </span>
            <Badge tone={f.effective ? 'solid' : 'muted'}>{f.effective ? 'on' : 'off'}</Badge>
            {canManage && (
              <span className="flex flex-wrap gap-1">
                {f.override !== true && (
                  <Button size="sm" disabled={action.busy} onClick={() => void force(f, true)}>
                    Turn on
                  </Button>
                )}
                {f.override !== false && (
                  <Button size="sm" disabled={action.busy} onClick={() => void force(f, false)}>
                    Turn off
                  </Button>
                )}
                {f.override !== null && (
                  <Button size="sm" variant="ghost" disabled={action.busy} onClick={() => void clear(f)}>
                    Clear
                  </Button>
                )}
              </span>
            )}
          </li>
        ))}
      </ul>
    </Card>
  )
}

/**
 * Make this player an admin (admins.manage). The account is linked to the
 * player; the generated password is shown here once, to pass on in person.
 */
export function MakeAdmin({ d, onMade }: { d: AdminUserDetail; onMade: () => void }) {
  const me = useAdminSession((s) => s.me)
  if (!me) return null
  return <MakeAdminForm d={d} onMade={onMade} me={me} />
}

function MakeAdminForm({ d, onMade, me }: { d: AdminUserDetail; onMade: () => void; me: AdminMe }) {
  const action = useAction()
  const { options } = useRoleOptions(me)
  const [open, setOpen] = useState(false)
  const suggested = (d.user.username ?? d.user.tgUsername ?? '').toLowerCase().replace(/[^a-z0-9_.]/g, '').slice(0, 32)
  const [form, setForm] = useState({ name: d.user.fullName ?? '', username: suggested, email: d.user.email ?? '', role: 'viewer' })
  const [tried, setTried] = useState(false)
  const [secret, setSecret] = useState<string | null>(null)
  const parsed = adminCreateBody.pick({ name: true, username: true, role: true }).extend({ email: adminCreateBody.shape.email.optional() }).safeParse({ ...form, email: form.email.trim() || undefined })
  const problems: Record<string, string | undefined> = parsed.success ? {} : problemsOf(parsed.error.issues)
  const picked = options.find((o) => o.key === form.role)
  if (picked && cannotGive(me, picked)) problems.role = cannotGive(me, picked) ?? undefined
  const err = (k: string) => (tried ? problems[k] : undefined)

  if (secret)
    return (
      <ShownOnce title={`${form.name} is now an admin. Username ${form.username}, password:`} value={secret} onDone={() => setSecret(null)} doneLabel="I have passed it on">
        Shown once. Give it to them in person or over a trusted channel, with the master password. At their first sign-in they set up an authenticator app{form.email.trim() ? ' or get a code by email' : ''}.
      </ShownOnce>
    )

  return (
    <Card
      title="Make admin"
      subtitle="Gives this player access to the admin screen, with an admin account of its own."
      actions={
        !open && (
          <Button size="sm" onClick={() => setOpen(true)}>
            Make admin
          </Button>
        )
      }
    >
      {open ? (
        <form
          className="grid gap-3 sm:grid-cols-2"
          noValidate
          onSubmit={async (e) => {
            e.preventDefault()
            setTried(true)
            if (!parsed.success || problems.role) return
            const roleName = picked?.name ?? form.role
            if (!(await askConfirm(`Make ${d.user.username ? `@${d.user.username}` : form.name} an admin with the role ${roleName}?`, 'Make admin', form.role === 'super_admin'))) return
            const r = await action.run(() => adminCall<{ password: string }>('POST', `/users/${d.user.id}/make-admin`, parsed.data))
            if (r) {
              setSecret(r.password)
              onMade()
            }
          }}
        >
          <Field label="Full name" error={err('name')}>
            <TextInput autoCapitalize="words" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Admin username" hint="3 to 32 of a-z, 0-9, dot and underscore." error={err('username')}>
            <TextInput autoCapitalize="off" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
          </Field>
          <Field label="Email (recommended)" hint="Sign-in codes and password resets go here." error={err('email')}>
            <TextInput type="email" inputMode="email" autoCapitalize="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </Field>
          <Field label="Role" error={err('role')}>
            <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              {options.map((r) => (
                <option key={r.key} value={r.key} disabled={!!cannotGive(me, r)}>
                  {r.name}
                  {cannotGive(me, r) ? ' (not yours to give)' : ''}
                </option>
              ))}
            </Select>
          </Field>
          <Err message={action.error} className="sm:col-span-2" />
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <Button type="submit" variant="solid" busy={action.busy}>
              Make admin
            </Button>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <p className="text-[13px] text-neutral-600">Not an admin.</p>
      )}
    </Card>
  )
}

const STATUS_TONE: Record<AdminNotification['status'], 'solid' | 'outline' | 'muted' | 'dashed'> = {
  sent: 'outline',
  pending: 'dashed',
  sending: 'dashed',
  failed: 'solid',
  skipped: 'muted',
}

/** One message: channel, kind, status, its plain text and why it failed, if it did. */
export function NotificationRow({ n, showUser }: { n: AdminNotification; showUser?: boolean }) {
  return (
    <li className="admin-in px-4 py-2.5 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={STATUS_TONE[n.status]}>{n.status}</Badge>
        <Badge tone="muted">{CHANNEL_LABELS[n.channel] ?? n.channel}</Badge>
        <span className="font-semibold">
          {n.kind.replace(/_/g, ' ')}
          {n.templateKey ? ` · ${n.templateKey}` : ''}
        </span>
        {showUser && <span className="text-neutral-600">{n.username ? `@${n.username}` : 'no username'}</span>}
        <span className="ml-auto text-neutral-500">{n.sentAt ? `sent ${when(n.sentAt)}` : n.status === 'pending' ? `due ${when(n.notBefore)}` : when(n.createdAt)}</span>
      </div>
      <p className="mt-1 line-clamp-3 whitespace-pre-line text-neutral-700 [overflow-wrap:anywhere]">{plainText(n.text)}</p>
      {n.error && (
        <p className="mt-1 font-semibold [overflow-wrap:anywhere]">
          {n.status === 'failed' ? 'Failed' : 'Last error'}: {n.error}
          {n.attempts > 1 ? ` (${n.attempts} tries)` : ''}
        </p>
      )}
    </li>
  )
}

export function PlayerBotMessages({ d }: { d: AdminUserDetail }) {
  return (
    <Card title="Messages" subtitle="Latest 30 sent (or waiting) to this player, on every channel." bodyClassName="p-0">
      {d.notifications.length === 0 ? (
        <p className="p-4 text-[13px] text-neutral-600">Nothing has been sent to this player yet.</p>
      ) : (
        <ul className="max-h-[420px] divide-y divide-black/10 overflow-y-auto">
          {d.notifications.map((n) => (
            <NotificationRow key={n.id} n={n} />
          ))}
        </ul>
      )}
    </Card>
  )
}
