/**
 * Players: search, filters (including Holds Raffs and Not claimed yet) with a
 * CSV of what is shown, and one player's detail. Every action names the
 * player by id, so it works for web accounts with no Telegram id.
 */
import { useState, type ReactNode } from 'react'
import { ArrowLeft, Check as CheckIcon, ChevronRight, Download, Link2, Search } from 'lucide-react'
import type { AdminApproval, AdminResetResult, AdminUserDetail, AdminUserSummary } from '@raffwin/shared/admin-types'
import type { ClaimLinkResult } from '@raffwin/shared/admin-web'
import { adminCall } from '../adminSession'
import { players as playersApi } from '../api'
import { CopyButton } from '../secrets'
import { fmt, useAction, useLoad, when } from '../hooks'
import { askText } from '../ask'
import { PhoneLink } from '../PhoneLink'
import { Badge, Button, Card, Empty, Err, KeyValues, Loading, Notice, Segmented, Select, TabHeading, TextInput } from '../ui'
import { PlayerTags } from '../tags/PlayerTags'
import { TagChip } from '../tags/TagChip'
import { TagsManager } from '../tags/TagsManager'
import { useTags } from '../tags/useTags'
import { BulkAdjust } from './BulkAdjust'
import { MakeAdmin, PlayerBotMessages, PlayerDelivery, PlayerEngagement, PlayerFeatures } from './PlayerCards'
import { PlayerPickDialog } from '../PlayerPick'

type Filter = '' | 'no_phone' | 'blocked' | 'inactive' | 'holds_raffs' | 'unclaimed'
const FILTERS: { value: Filter; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'holds_raffs', label: 'Holds Raffs' },
  { value: 'unclaimed', label: 'Not claimed yet' },
  { value: 'no_phone', label: 'No phone' },
  { value: 'inactive', label: 'Inactive 2d+' },
  { value: 'blocked', label: 'Blocked Telegram bot' },
]

/** What must be typed to delete a player; the server asks for exactly this */
const deleteConfirmation = (u: { id: string; username: string | null; telegramId: number | null }) => u.username ?? (u.telegramId !== null ? String(u.telegramId) : u.id)

/** How a player is named in sentences when they have no username */
const playerName = (u: { username: string | null; fullName?: string | null }) => (u.username ? `@${u.username}` : u.fullName ? u.fullName : 'this player')

export function PlayersTab({ can, superAdmin }: { can: string[]; superAdmin: boolean }) {
  const [q, setQ] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('')
  const [tag, setTag] = useState('')
  const [showTags, setShowTags] = useState(false)
  const { tags, byId } = useTags()
  const { data, error, busy } = useLoad<AdminUserSummary[]>(`/users?q=${encodeURIComponent(query)}${filter ? `&filter=${filter}` : ''}${tag ? `&tag=${tag}` : ''}`, 15_000)
  const [selected, setSelected] = useState<string | null>(null)
  const canBulk = can.includes('users.adjust.request')
  // Picking players for a bulk adjustment: the picks survive new searches and filters
  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState<Map<string, AdminUserSummary>>(new Map())
  const [reviewing, setReviewing] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const toggle = (u: AdminUserSummary) =>
    setPicked((m) => {
      const next = new Map(m)
      if (next.has(u.id)) next.delete(u.id)
      else next.set(u.id, u)
      return next
    })
  const remove = (ids: string[]) =>
    setPicked((m) => {
      const next = new Map(m)
      for (const id of ids) next.delete(id)
      return next
    })
  const allShownPicked = !!data?.length && data.every((u) => picked.has(u.id))
  const exporter = useAction()

  if (selected)
    return (
      <PlayerDetail
        id={selected}
        can={can}
        superAdmin={superAdmin}
        onBack={(message) => {
          setSelected(null)
          if (message) setDone(message)
        }}
      />
    )
  if (reviewing)
    return (
      <BulkAdjust
        picked={[...picked.values()]}
        superAdmin={superAdmin}
        onRemove={remove}
        onBack={() => setReviewing(false)}
        onDone={(message) => {
          setDone(message)
          setPicked(new Map())
          setPicking(false)
          setReviewing(false)
        }}
      />
    )

  return (
    <>
      <TabHeading
        title="Players"
        sub="Search by username, name, phone, email or Telegram id."
        aside={
          <>
          <Button size="sm" icon={<Download size={14} />} busy={exporter.busy} onClick={() => void exporter.run(() => playersApi.exportCsv(query, filter, tag))}>
            CSV
          </Button>
          <Button size="sm" variant={showTags ? 'solid' : 'outline'} onClick={() => setShowTags(!showTags)}>
            Tags
          </Button>
          {canBulk && (
            <Button
              size="sm"
              variant={picking ? 'solid' : 'outline'}
              onClick={() => {
                if (picking) setPicked(new Map())
                setPicking(!picking)
              }}
            >
              {picking ? 'Stop selecting' : 'Select for bulk adjust'}
            </Button>
          )}
          </>
        }
      />
      {showTags && (
        <div className="mb-4">
          <TagsManager
            canManage={can.includes('tags.manage')}
            canTag={can.includes('users.tag')}
            canBlock={can.includes('users.suspend')}
            onShow={(id) => {
              setTag(id)
              setShowTags(false)
            }}
          />
        </div>
      )}
      {done && (
        <Notice tone="success" className="mb-3" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Segmented<Filter> size="sm" value={filter} onChange={setFilter} options={FILTERS} />
        <Select aria-label="Tag" className="h-9 w-auto min-w-[150px] text-[12.5px]" value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="">Any tag</option>
          {(tags ?? [])
            .filter((t) => !t.archivedAt || t.id === tag)
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} ({fmt(t.players)})
              </option>
            ))}
        </Select>
      </div>
      <form
        className="mb-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          setQuery(q.trim())
        }}
      >
        <label className="relative min-w-0 flex-1">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
          <TextInput className="pl-9" placeholder="e.g. ada_obi or 0803..." value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <Button type="submit" variant="solid" busy={busy}>
          Search
        </Button>
      </form>
      <Err message={error ?? exporter.error} />
      {picking && data && data.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-[12.5px] text-neutral-600">
          <span>Tap players to select them. Search again to add more; your picks stay.</span>
          <Button
            size="sm"
            className="ml-auto"
            onClick={() =>
              setPicked((m) => {
                const next = new Map(m)
                for (const u of data) {
                  if (allShownPicked) next.delete(u.id)
                  else next.set(u.id, u)
                }
                return next
              })
            }
          >
            {allShownPicked ? `Unselect these ${data.length}` : `Select all ${data.length} shown`}
          </Button>
        </div>
      )}
      {!data ? (
        <Loading />
      ) : data.length === 0 ? (
        <Empty title="No players found">{filter || tag ? 'Nobody matches this filter and search.' : undefined}</Empty>
      ) : (
        <ul className="grid gap-2 lg:grid-cols-2">
          {data.map((u) => {
            const on = picked.has(u.id)
            return (
              <li
                key={u.id}
                className={`admin-in min-w-0 rounded-xl border bg-white transition-[box-shadow,border-color] duration-200 hover:border-black/40 hover:shadow-[0_6px_20px_-12px_rgba(0,0,0,0.35)] ${on ? 'border-black ring-1 ring-black' : 'border-black/15'}`}
              >
                <button
                  type="button"
                  aria-pressed={picking ? on : undefined}
                  onClick={() => (picking ? toggle(u) : setSelected(u.id))}
                  className="flex w-full min-w-0 items-center gap-3 p-3.5 pb-2 text-left"
                >
                  {picking ? (
                    <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 ${on ? 'border-black bg-black text-white' : 'border-black/25 bg-white'}`}>
                      {on && <CheckIcon size={18} strokeWidth={3} />}
                    </span>
                  ) : (
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-[14px] font-bold uppercase">
                      {(u.username ?? u.fullName ?? '?').slice(0, 1)}
                    </span>
                  )}
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="font-bold">@{u.username ?? '-'}</span>
                    {u.status !== 'active' && <Badge tone="solid">{u.status}</Badge>}
                    {!u.hasPassword && <Badge tone="dashed">not claimed yet</Badge>}
                    {u.botBlocked && <Badge tone="dashed">blocked Telegram bot</Badge>}
                    <span className="ml-auto text-[12.5px] font-semibold">{fmt(u.balance)} Raffs</span>
                  </span>
                  <span className="block truncate text-[12.5px] text-neutral-600">{u.fullName ?? 'No name yet'}</span>
                  <span className="block truncate text-[11.5px] text-neutral-500">
                    {[u.email ? `${u.email}${u.emailVerified ? '' : ' (not verified)'}` : null, u.telegramId !== null ? `Telegram ${u.telegramId}` : null, `seen ${when(u.lastSeenAt)}`].filter(Boolean).join(' · ')}
                  </span>
                  {u.tagIds.some((id) => !byId.get(id)?.isDefault) && (
                    <span className="mt-1 flex flex-wrap gap-1">
                      {u.tagIds
                        .map((id) => byId.get(id))
                        .filter((t) => t && !t.isDefault)
                        .map((t) => t && <TagChip key={t.id} tag={t} />)}
                    </span>
                  )}
                </span>
                  {!picking && <ChevronRight size={16} className="shrink-0 text-neutral-400" />}
                </button>
                {/* Outside the button: the number is a call link with its own copy button */}
                <div className="px-3.5 pb-3 pl-[66px]">
                  <PhoneLink phone={u.phone} verified={u.phoneVerified} size="sm" />
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {picking && picked.size > 0 && (
        <div className="admin-in sticky bottom-3 z-10 mt-4 flex flex-wrap items-center gap-2 rounded-xl border-2 border-black bg-white p-3 shadow-[0_10px_30px_-12px_rgba(0,0,0,0.45)]">
          <span className="text-[13px] font-bold">{fmt(picked.size)} selected</span>
          <Button size="sm" variant="ghost" onClick={() => setPicked(new Map())}>
            Clear
          </Button>
          <Button size="sm" variant="solid" className="ml-auto" onClick={() => setReviewing(true)}>
            Adjust balances
          </Button>
        </div>
      )}
    </>
  )
}

function PlayerDetail({ id, can, superAdmin, onBack }: { id: string; can: string[]; superAdmin: boolean; onBack: (message?: string) => void }) {
  const { data: d, error, reload } = useLoad<AdminUserDetail>(`/users/${id}`, 10_000)
  const action = useAction()
  const [done, setDone] = useState<string | null>(null)
  const status = async (to: 'suspend' | 'reinstate') => {
    const reason = await askText(`Why ${to}?`, { confirm: to === 'suspend' ? 'Suspend' : 'Reinstate', danger: to === 'suspend' })
    if (reason) void action.run(() => adminCall('POST', `/users/${id}/${to}`, { reason })).then(reload)
  }
  const [pickingReferrer, setPickingReferrer] = useState(false)
  const assignReferrer = () => setPickingReferrer(true)
  const referrerPicked = async (p: AdminUserSummary) => {
    setPickingReferrer(false)
    const who = playerName(p)
    const reason = await askText(`Set ${who} as the referrer. Why? (recorded in the audit log)`)
    if (!reason) return
    // By player id: unique, and works for every account, with or without a username or Telegram
    const updated = await action.run(() => adminCall<AdminUserDetail>('POST', `/users/${id}/referrer`, { referrer: p.id, reason }))
    if (updated) {
      setDone(`Now referred by ${updated.user.referredByUsername ? `@${updated.user.referredByUsername}` : who}. They earn 10% on this player's entries from now on.`)
      reload()
    }
  }
  const adjust = async () => {
    const raffs = Number((await askText('Raffs to credit (negative to debit)', { placeholder: 'e.g. 500 or -200', unit: 'raffs' })) ?? '')
    if (!Number.isInteger(raffs) || raffs === 0) return
    const told = raffs > 0 ? ' The player is told when the Raffs land.' : ''
    const reason = await askText(superAdmin ? `Why? It happens at once and is recorded.${told}` : `Why? A second admin approves before it happens.${told}`)
    if (reason)
      void action.run(() => adminCall<AdminApproval>('POST', `/users/${id}/adjust`, { raffs, reason })).then((a) => {
        if (!a) return
        setDone(a.status === 'approved' ? `Done: ${a.summary}` : `Queued for approval: ${a.summary}`)
        reload()
      })
  }
  return (
    <div className="admin-in grid gap-4">
      <div>
        <Button variant="ghost" size="sm" icon={<ArrowLeft size={15} />} onClick={() => onBack()}>
          Players
        </Button>
      </div>
      <Err message={error ?? action.error} />
      {pickingReferrer && (
        <PlayerPickDialog
          title="Referred by which player?"
          note="Registered players only. They earn 10% on this player's entries from now on; it cannot be changed later."
          excludeId={id}
          onPick={(p) => void referrerPicked(p)}
          onCancel={() => setPickingReferrer(false)}
        />
      )}
      {done && (
        <Notice tone="success" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      {!d ? (
        <Loading />
      ) : (
        <>
          <Card
            title={
              <span className="flex flex-wrap items-center gap-2">
                @{d.user.username ?? '-'} <Badge tone={d.user.status === 'active' ? 'outline' : 'solid'}>{d.user.status}</Badge>
              </span>
            }
            subtitle={d.user.fullName ?? 'No name yet'}
            actions={
              <>
                {can.includes('users.suspend') &&
                  (d.user.status === 'active' ? (
                    <Button size="sm" onClick={() => void status('suspend')}>
                      Suspend
                    </Button>
                  ) : (
                    <Button size="sm" onClick={() => void status('reinstate')}>
                      Reinstate
                    </Button>
                  ))}
                {can.includes('users.referrer.assign') && !d.user.referredByUsername && (
                  <Button size="sm" onClick={() => void assignReferrer()}>
                    Set referred by
                  </Button>
                )}
                {can.includes('users.adjust.request') && (
                  <Button size="sm" variant="solid" onClick={() => void adjust()}>
                    {superAdmin ? 'Adjust balance' : 'Ask to adjust'}
                  </Button>
                )}
              </>
            }
          >
            <KeyValues
              rows={[
                ['Balance', `${fmt(d.user.balance)} Raffs`, 'strong'],
                ['Ledger says', d.ledgerBalance !== d.user.balance ? <Badge tone="solid">{fmt(d.ledgerBalance)} · MISMATCH</Badge> : fmt(d.ledgerBalance)],
                ['Phone', <PhoneLink key="phone" phone={d.user.phone} verified={d.user.phoneVerified} size="lg" className="justify-end" />, 'strong'],
                ['Email', d.user.email ? `${d.user.email}${d.user.emailVerified ? ' (verified)' : ' (not verified)'}` : 'none'],
                [
                  'Account',
                  !d.user.hasPassword ? (
                    <Badge key="acct" tone="dashed">
                      not claimed yet · joined on Telegram
                    </Badge>
                  ) : d.user.claimedAt ? (
                    `claimed ${when(d.user.claimedAt)}`
                  ) : (
                    'web account'
                  ),
                ],
                ...(d.user.telegramId !== null
                  ? ([
                      ['Telegram id', String(d.user.telegramId)],
                      ['Telegram bot can message', d.user.botBlocked ? <Badge tone="solid">no · blocked the bot</Badge> : 'yes'],
                    ] as [string, ReactNode][])
                  : []),
                ['Referred by', d.user.referredByUsername ? `@${d.user.referredByUsername}` : 'nobody'],
                ['Referred', `${d.referrals.people} people, earned ${fmt(d.referrals.raffsEarned)} Raffs`],
                ['Admin', d.admin ? `${d.admin.name} · ${d.admin.role.replace(/_/g, ' ')}${d.admin.status === 'disabled' ? ' (disabled)' : ''}` : 'no'],
              ]}
            />
          </Card>

          {can.includes('users.claim_link') && !d.user.hasPassword && d.user.telegramId !== null && <ClaimLink d={d} />}

          {can.includes('admins.manage') && !d.admin && <MakeAdmin d={d} onMade={reload} />}

          {can.includes('users.delete') && <DeletePlayer d={d} onDeleted={onBack} />}

          <PlayerTags d={d} canTag={can.includes('users.tag')} canBlock={can.includes('users.suspend')} onChanged={reload} />

          <div className="grid gap-4 xl:grid-cols-2">
            <PlayerEngagement d={d} />
            <PlayerDelivery d={d} />
            <PlayerFeatures d={d} canManage={can.includes('features.manage')} onChanged={reload} />
            <PlayerBotMessages d={d} />
          </div>

          <div className="grid gap-4 xl:grid-cols-2">
            <Card title="Ledger" subtitle="Latest 100" bodyClassName="p-0">
              {d.ledger.length === 0 ? (
                <p className="p-4 text-[13px] text-neutral-600">Nothing yet.</p>
              ) : (
                <ul className="divide-y divide-black/10">
                  {d.ledger.map((l) => (
                    <li key={l.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2.5 text-[12.5px]">
                      <span className="font-semibold">{l.type}</span>
                      <span className="ml-auto font-bold tabular-nums">
                        {l.raffs > 0 ? '+' : ''}
                        {fmt(l.raffs)} → {fmt(l.balanceAfter)}
                      </span>
                      <span className="w-full break-words text-neutral-500">
                        {when(l.createdAt)}
                        {l.note ? ` · ${l.note}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
            <Card title="Entries" bodyClassName="p-0">
              {d.entries.length === 0 ? (
                <p className="p-4 text-[13px] text-neutral-600">No entries yet.</p>
              ) : (
                <ul className="divide-y divide-black/10">
                  {d.entries.map((e) => (
                    <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2.5 text-[12.5px]">
                      <span className="min-w-0 font-semibold">{e.raffleName}</span>
                      <span className="ml-auto font-bold">x{e.qty}</span>
                      <span className="w-full text-neutral-500">
                        {when(e.createdAt)} · tickets {e.ticketFrom}-{e.ticketTo} · {fmt(e.raffsSpent)} Raffs
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        </>
      )}
    </div>
  )
}

/** Super admin: remove this player for good. The server saves a backup first; the audit log keeps who it was. */
function DeletePlayer({ d, onDeleted }: { d: AdminUserDetail; onDeleted: (message: string) => void }) {
  const action = useAction()
  const [mismatch, setMismatch] = useState<string | null>(null)
  const expected = deleteConfirmation(d.user)
  const remove = async () => {
    setMismatch(null)
    const typed = await askText(
      `Delete ${d.user.username ? `@${d.user.username}` : 'this player'} for good? Their account, tickets, Raffs, purchases, transfers, KYC and messages are removed; the audit log keeps who they were. They could sign up again as a brand-new player. Type ${expected} to confirm.`,
      { placeholder: expected, confirm: 'Next', danger: true },
    )
    if (typed === null) return
    if (typed.trim().replace(/^@/, '').toLowerCase() !== expected.toLowerCase()) {
      setMismatch(`That does not match ${expected}. Nothing was deleted.`)
      return
    }
    const reason = await askText('Why? (recorded in the audit log)', { confirm: 'Delete for good', danger: true })
    if (!reason) return
    const r = await action.run(() => adminCall<AdminResetResult>('POST', `/users/${d.user.id}/delete`, { confirm: typed.trim(), reason }))
    if (r) onDeleted(`Deleted ${playerName(d.user)} for good. Backup saved as ${r.backupFile.split('/').pop()}.`)
  }
  return (
    <Card title="Delete player for good" subtitle="Removes the account and everything that is theirs. A backup is saved on the server first.">
      <Err message={mismatch ?? action.error} />
      <Button variant="danger" busy={action.busy} onClick={() => void remove()}>
        Delete this player
      </Button>
    </Card>
  )
}

/**
 * A one-time account link for a Telegram-era player who has not set a
 * password and cannot be reached another way (spec 8.4.6). The link is shown
 * here once and stored nowhere; pass it to them yourself.
 */
function ClaimLink({ d }: { d: AdminUserDetail }) {
  const action = useAction()
  const [made, setMade] = useState<ClaimLinkResult | null>(null)
  const make = async () => {
    const reason = await askText(`Make a one-time account link for ${playerName(d.user)}? Whoever opens it can set this account's password, so send it only to them. Why?`, {
      confirm: 'Make link',
      placeholder: 'How you know it is them',
    })
    if (!reason) return
    const r = await action.run(() => playersApi.claimLink(d.user.id, reason))
    if (r) setMade(r)
  }
  return (
    <Card title="Account link" subtitle="This player joined on Telegram and has not set a password, so they cannot sign in on the web yet.">
      <Err message={action.error} />
      {made ? (
        <div className="grid gap-2">
          <p className="select-all break-all rounded-lg bg-neutral-100 px-3 py-2 font-mono text-[13px] font-semibold">{made.link}</p>
          <div className="flex flex-wrap items-center gap-2">
            <CopyButton value={made.link} label="Copy link" />
            <span className="text-[12px] text-neutral-600">Works once, until {when(made.expiresAt)}. Shown only now; it is not stored.</span>
          </div>
          <Button size="sm" variant="ghost" className="justify-self-start" onClick={() => setMade(null)}>
            I have sent it
          </Button>
        </div>
      ) : (
        <Button icon={<Link2 size={14} />} busy={action.busy} onClick={() => void make()}>
          Make a one-time link
        </Button>
      )}
    </Card>
  )
}
