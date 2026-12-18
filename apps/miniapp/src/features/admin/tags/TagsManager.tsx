/**
 * Players > Tags: every tag with how many players carry it. Super admins make
 * and edit tags; admins who may tag players add or remove a tag for a pasted
 * list of players. "Show players" filters the players list by the tag.
 */
import { useEffect, useState } from 'react'
import { Check as CheckIcon, Pencil, Plus, Search, Users, X } from 'lucide-react'
import { TAG_COLORS, type TagColor } from '@raffwin/shared'
import type { TagBody } from '@raffwin/shared/admin-schemas'
import type { AdminTag, AdminUserSummary } from '@raffwin/shared/admin-types'
import { cn } from '@/components/ui/cn'
import { adminCall } from '../adminSession'
import { askText } from '../ask'
import { fmt, useAction, useLoad } from '../hooks'
import { Button, Card, Err, Field, Notice, Segmented, Switch, TextArea, TextInput } from '../ui'
import { TagChip } from './TagChip'
import { SWATCH } from './tagColors'
import { reloadTags, useTags } from './useTags'

type Editing = { id: string | null; form: TagBody } | null

const blank: TagBody = { name: '', color: 'blue', description: '', public: false, isDefault: false, blocksEntries: false, archived: false }

export function TagsManager({ canManage, canTag, canBlock, onShow }: { canManage: boolean; canTag: boolean; canBlock: boolean; onShow: (tagId: string) => void }) {
  const { tags, error } = useTags()
  const [editing, setEditing] = useState<Editing>(null)
  const [members, setMembers] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const shown = (tags ?? []).filter((t) => showArchived || !t.archivedAt)
  const archived = (tags ?? []).filter((t) => t.archivedAt).length

  return (
    <Card
      title="Player tags"
      subtitle="Labels for admins. Use them to keep players out of raffles, or to run raffles for some players only."
      actions={
        canManage && (
          <Button size="sm" variant="solid" icon={<Plus size={14} />} onClick={() => setEditing({ id: null, form: blank })}>
            New tag
          </Button>
        )
      }
    >
      <Err message={error} />
      {editing && <TagForm editing={editing} onClose={() => setEditing(null)} />}
      {!tags ? (
        <p className="text-[13px] text-neutral-600">Loading tags...</p>
      ) : (
        <ul className="grid gap-2">
          {shown.map((t) => (
            <li key={t.id} className="rounded-xl border border-black/10 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <TagChip tag={t} />
                <span className="text-[12px] font-semibold text-neutral-600">{fmt(t.players)} {t.players === 1 ? 'player' : 'players'}</span>
                {t.system && <span className="text-[11px] font-semibold uppercase tracking-wide text-neutral-400">built in</span>}
                <span className="ml-auto flex flex-wrap gap-1">
                  <Button size="sm" variant="ghost" icon={<Users size={13} />} onClick={() => onShow(t.id)}>
                    Show players
                  </Button>
                  {canTag && !t.archivedAt && (canBlock || !t.blocksEntries) && (
                    <Button size="sm" variant="ghost" onClick={() => setMembers(members === t.id ? null : t.id)}>
                      Add or remove players
                    </Button>
                  )}
                  {canManage && (
                    <Button size="sm" variant="ghost" icon={<Pencil size={13} />} onClick={() => setEditing({ id: t.id, form: toForm(t) })}>
                      Edit
                    </Button>
                  )}
                </span>
              </div>
              <p className="mt-1 text-[12px] text-neutral-600">{describe(t)}</p>
              {members === t.id && <Members tag={t} onDone={() => setMembers(null)} />}
            </li>
          ))}
        </ul>
      )}
      {archived > 0 && (
        <button type="button" className="mt-2 text-[12px] font-semibold underline" onClick={() => setShowArchived(!showArchived)}>
          {showArchived ? 'Hide archived tags' : `Show ${archived} archived`}
        </button>
      )}
    </Card>
  )
}

function describe(t: AdminTag): string {
  const parts = [t.description]
  if (t.blocksEntries) parts.push('Cannot enter any raffle.')
  if (t.isDefault) parts.push('Given to every new player.')
  if (t.public) parts.push('Players see this name on raffles limited to it.')
  if (t.archivedAt) parts.push('Archived.')
  return parts.filter(Boolean).join(' ')
}

const toForm = (t: AdminTag): TagBody => ({
  name: t.name,
  color: t.color,
  description: t.description,
  public: t.public,
  isDefault: t.isDefault,
  blocksEntries: t.blocksEntries,
  archived: !!t.archivedAt,
})

function TagForm({ editing, onClose }: { editing: NonNullable<Editing>; onClose: () => void }) {
  const [form, setForm] = useState<TagBody>(editing.form)
  const action = useAction()
  const { byId } = useTags()
  const system = editing.id ? (byId.get(editing.id)?.system ?? null) : null
  const put = (patch: Partial<TagBody>) => setForm({ ...form, ...patch })
  const save = () =>
    void action.run(() => (editing.id ? adminCall<AdminTag>('PUT', `/tags/${editing.id}`, form) : adminCall<AdminTag>('POST', '/tags', form))).then((t) => {
      if (!t) return
      void reloadTags()
      onClose()
    })

  const toggle = (label: string, hint: string, value: boolean, onChange: (v: boolean) => void, locked = false) => (
    <div className={cn('flex items-start justify-between gap-3', locked && 'opacity-60')}>
      <span className="min-w-0">
        <span className="block text-[12.5px] font-semibold text-neutral-800">{label}</span>
        <span className="block text-[11.5px] leading-snug text-neutral-500">{hint}</span>
      </span>
      <Switch checked={value} onChange={onChange} label={label} disabled={locked} />
    </div>
  )

  return (
    <div className="admin-in mb-3 grid gap-3 rounded-xl border-2 border-black p-3">
      <p className="text-[13px] font-bold">{editing.id ? `Edit "${editing.form.name}"` : 'New tag'}</p>
      <Err message={action.error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" hint="e.g. VIP, Staff, Lagos, Suspected fraud">
          <TextInput value={form.name} maxLength={30} onChange={(e) => put({ name: e.target.value })} />
        </Field>
        <Field label="Colour" group>
          <div className="flex flex-wrap gap-1.5">
            {TAG_COLORS.map((c: TagColor) => (
              <button
                key={c}
                type="button"
                aria-label={c}
                aria-pressed={form.color === c}
                onClick={() => put({ color: c })}
                className={cn('h-7 w-7 rounded-full', SWATCH[c], form.color === c ? 'ring-2 ring-black ring-offset-2' : 'ring-1 ring-black/10')}
              />
            ))}
          </div>
        </Field>
      </div>
      <Field label="What it is for" hint="For admins; players never see it.">
        <TextInput value={form.description} maxLength={200} onChange={(e) => put({ description: e.target.value })} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        {toggle('Keep out of every raffle', 'Players with it cannot enter any raffle. Tickets they already hold stay valid.', form.blocksEntries, (v) => put({ blocksEntries: v }), system === 'blocked')}
        {toggle('Players can see its name', 'A raffle limited to it says "For ' + (form.name || 'this tag') + ' players".', form.public, (v) => put({ public: v }))}
        {toggle('Give to every new player', 'Added automatically at sign-up.', form.isDefault, (v) => put({ isDefault: v }), system === 'default')}
        {toggle('Archived', 'Hidden from choices; players keep it, and it no longer blocks anyone.', form.archived, (v) => put({ archived: v }), !!system)}
      </div>
      <div className="flex gap-2">
        <Button variant="solid" busy={action.busy} disabled={form.name.trim().length < 2} onClick={save}>
          {editing.id ? 'Save tag' : 'Create tag'}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

type MembersResult = { changed: number; matched: number; notFound: string[]; ambiguous: string[] }

/**
 * Add a tag to, or take it from, players picked from a search (or, for a long
 * list, pasted). Picks survive new searches. Removing lists only the players
 * who have the tag. Sent by player id, so each pick is exactly one player.
 */
function Members({ tag, onDone }: { tag: AdminTag; onDone: () => void }) {
  const [mode, setMode] = useState<'add' | 'remove'>('add')
  const [q, setQ] = useState('')
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<Map<string, AdminUserSummary>>(new Map())
  const [pasting, setPasting] = useState(false)
  const [text, setText] = useState('')
  const [result, setResult] = useState<string | null>(null)
  const action = useAction()

  // Search as the admin types, a moment after they stop
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(q.trim()), 300)
    return () => window.clearTimeout(t)
  }, [q])
  const found = useLoad<AdminUserSummary[]>(`/users?q=${encodeURIComponent(query)}${mode === 'remove' ? `&tag=${tag.id}` : ''}`)

  const lines = text
    .split(/[\n,;]+/)
    .map((l) => l.trim())
    .filter(Boolean)
  const count = pasting ? lines.length : picked.size
  const switchMode = (m: 'add' | 'remove') => {
    setMode(m)
    setPicked(new Map())
    setResult(null)
  }
  const toggle = (u: AdminUserSummary) =>
    setPicked((prev) => {
      const next = new Map(prev)
      if (next.has(u.id)) next.delete(u.id)
      else next.set(u.id, u)
      return next
    })

  const submit = async () => {
    const reason = await askText(
      tag.blocksEntries && mode === 'add' ? `Why keep ${count === 1 ? 'this player' : `these ${count} players`} out of raffles? (recorded in the audit log)` : 'Why? (recorded in the audit log)',
      { confirm: mode === 'add' ? 'Add tag' : 'Remove tag', danger: tag.blocksEntries && mode === 'add' },
    )
    if (!reason) return
    const players = pasting ? lines : [...picked.values()].map((u) => u.id)
    const r = await action.run(() => adminCall<MembersResult>('POST', `/tags/${tag.id}/players`, { action: mode, players, reason }))
    if (!r) return
    void reloadTags()
    found.reload()
    if (pasting) setText([...r.notFound, ...r.ambiguous].join('\n'))
    else setPicked(new Map())
    setResult(
      `${mode === 'add' ? 'Added to' : 'Removed from'} ${fmt(r.changed)} player${r.changed === 1 ? '' : 's'}` +
        (r.matched > r.changed ? ` (${fmt(r.matched - r.changed)} already ${mode === 'add' ? 'had it' : 'did not have it'})` : '') +
        (r.notFound.length ? `. Not found: ${r.notFound.length}.` : '.') +
        (r.ambiguous.length ? ` Matches more than one player (use a phone, an email or a Telegram id instead): ${r.ambiguous.length}.` : '') +
        (r.notFound.length || r.ambiguous.length ? ' Those are left in the box.' : ''),
    )
  }

  const list = found.data ?? []
  const allShown = list.length > 0 && list.every((u) => picked.has(u.id))
  return (
    <div className="admin-in mt-3 grid gap-2 border-t border-black/10 pt-3">
      <Segmented<'add' | 'remove'>
        size="sm"
        value={mode}
        onChange={switchMode}
        options={[
          { value: 'add', label: `Add "${tag.name}"` },
          { value: 'remove', label: `Remove "${tag.name}"` },
        ]}
      />

      {pasting ? (
        <Field label="Players" hint="One per line (or separated by commas): username, phone number (0803...), email or Telegram id. A username made only of digits needs its @. Up to 500.">
          <TextArea rows={5} value={text} placeholder={'@ada_obi\n08031234567\n5720065937'} onChange={(e) => setText(e.target.value)} />
        </Field>
      ) : (
        <>
          <label className="relative block">
            <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
            <TextInput
              className="pl-9"
              value={q}
              placeholder={mode === 'remove' ? `Search players with "${tag.name}"` : 'Search by username, name, phone or email'}
              onChange={(e) => setQ(e.target.value)}
            />
          </label>
          {picked.size > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {[...picked.values()].map((u) => (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => toggle(u)}
                  className="inline-flex items-center gap-1 rounded-full bg-black px-2 py-0.5 text-[11.5px] font-semibold text-white"
                  aria-label={`Unselect ${u.username ?? u.fullName ?? 'this player'}`}
                >
                  {u.username ? `@${u.username}` : (u.fullName ?? 'no username')} <X size={11} />
                </button>
              ))}
              <button type="button" className="text-[11.5px] font-semibold underline" onClick={() => setPicked(new Map())}>
                Clear
              </button>
            </div>
          )}
          <Err message={found.error} />
          <div className="max-h-72 overflow-y-auto rounded-lg border border-black/10">
            {!found.data ? (
              <p className="p-3 text-[12.5px] text-neutral-600">Searching...</p>
            ) : list.length === 0 ? (
              <p className="p-3 text-[12.5px] text-neutral-600">{mode === 'remove' ? `Nobody${query ? ' matching that' : ''} has "${tag.name}".` : 'No players match.'}</p>
            ) : (
              <ul className="divide-y divide-black/5">
                {list.map((u) => {
                  const on = picked.has(u.id)
                  const has = u.tagIds.includes(tag.id)
                  // Adding: players who already have it are shown, not picked
                  const already = mode === 'add' && has
                  return (
                    <li key={u.id}>
                      <button
                        type="button"
                        disabled={already}
                        aria-pressed={on}
                        onClick={() => toggle(u)}
                        className={cn('flex w-full items-center gap-2.5 px-3 py-2 text-left text-[12.5px] transition-colors disabled:cursor-default', on ? 'bg-neutral-100' : 'hover:bg-neutral-50')}
                      >
                        <span className={cn('flex h-4 w-4 shrink-0 items-center justify-center rounded border', on ? 'border-black bg-black text-white' : 'border-black/30', already && 'border-black/15 bg-neutral-100')}>
                          {(on || already) && <CheckIcon size={11} strokeWidth={3.5} className={already ? 'text-neutral-400' : undefined} />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-semibold">
                            @{u.username ?? '-'} <span className="font-normal text-neutral-500">{u.fullName ?? ''}</span>
                          </span>
                          <span className="block truncate text-[11px] text-neutral-500">
                            {[u.phone ?? 'no phone', u.email, u.telegramId !== null ? `Telegram ${u.telegramId}` : null].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                        {already && <span className="shrink-0 text-[11px] font-semibold text-neutral-500">has it</span>}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
          {list.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-neutral-500">
              <span>{list.length >= 100 ? 'Showing the first 100: search to narrow it down.' : `${list.length} shown.`} Your picks stay when you search again.</span>
              <button
                type="button"
                className="ml-auto font-semibold text-black underline"
                onClick={() =>
                  setPicked((prev) => {
                    const next = new Map(prev)
                    for (const u of list) {
                      if (mode === 'add' && u.tagIds.includes(tag.id)) continue
                      if (allShown) next.delete(u.id)
                      else next.set(u.id, u)
                    }
                    return next
                  })
                }
              >
                {allShown ? 'Unselect these' : 'Select all shown'}
              </button>
            </div>
          )}
        </>
      )}

      <Err message={action.error} />
      {result && <Notice tone="success">{result}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="solid" busy={action.busy} disabled={!count || count > 500} onClick={() => void submit()}>
          {mode === 'add' ? 'Add to' : 'Remove from'} {count ? `${fmt(count)} ` : ''}player{count === 1 ? '' : 's'}
        </Button>
        <Button size="sm" variant="ghost" onClick={onDone}>
          Close
        </Button>
        <button
          type="button"
          className="ml-auto text-[12px] font-semibold underline"
          onClick={() => {
            setPasting(!pasting)
            setResult(null)
          }}
        >
          {pasting ? 'Search and pick instead' : 'Paste a long list instead'}
        </button>
      </div>
    </div>
  )
}
