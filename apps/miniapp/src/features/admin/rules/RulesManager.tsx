/**
 * Entry rules: reusable conditions to enter a raffle. Make one once ("Regulars":
 * taken part in 3 draws AND holds 500 Raffs), then tick it on any raffle in
 * "Who can enter". Winner rules are the same, kept in their own list, ticked in
 * "Who can win" and checked at the draw. Editing a rule changes it for every
 * raffle that uses it.
 */
import { useState } from 'react'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { CONDITION_KINDS, CONDITIONS, ruleSummary, type ConditionKind, type EntryCondition, type RulePurpose } from '@raffwin/shared'
import type { EntryRuleBody } from '@raffwin/shared/admin-schemas'
import type { AdminEntryRule } from '@raffwin/shared/admin-types'
import { adminCall } from '../adminSession'
import { digits, fmt, useAction } from '../hooks'
import { Button, Card, Err, Field, IconButton, Segmented, Select, Switch, TextInput } from '../ui'
import { reloadRules, useRules } from './useRules'

type Form = { name: string; description: string; match: 'all' | 'any'; conditions: { kind: ConditionKind; value: string }[]; archived: boolean }
type Editing = { id: string | null; form: Form } | null
type Template = { name: string; description: string; match: 'all' | 'any'; conditions: EntryCondition[] }

/** Starting points: a tap fills the form, every number can be changed */
const ENTRY_TEMPLATES: Template[] = [
  { name: 'Regulars', description: 'Players who have taken part in draws and hold Raffs', match: 'all', conditions: [{ kind: 'drawn_raffles_min', value: 3 }, { kind: 'balance_min', value: 500 }] },
  { name: 'First timers', description: 'A raffle just for new players', match: 'all', conditions: [{ kind: 'raffles_max', value: 0 }] },
  { name: 'Big buyers', description: 'Players who have bought plenty of Raffs', match: 'all', conditions: [{ kind: 'bought_min', value: 5000 }] },
  { name: 'Verified', description: 'Phone shared and verification done', match: 'all', conditions: [{ kind: 'phone_verified', value: 0 }, { kind: 'kyc_complete', value: 0 }] },
  { name: 'Loyal', description: 'With us a month or more', match: 'all', conditions: [{ kind: 'account_days_min', value: 30 }] },
  { name: 'Never won', description: 'Give someone new a chance', match: 'all', conditions: [{ kind: 'never_won', value: 0 }] },
  { name: 'Inviters', description: 'Players who brought friends', match: 'all', conditions: [{ kind: 'referrals_min', value: 3 }] },
]

/** Winner rules are checked at the draw: a ticket whose owner falls short is passed over */
const WIN_TEMPLATES: Template[] = [
  { name: 'Verified winners', description: 'Only players who finished verification can win', match: 'all', conditions: [{ kind: 'kyc_complete', value: 0 }] },
  { name: 'Phone on file', description: 'We can call the winner', match: 'all', conditions: [{ kind: 'phone_verified', value: 0 }] },
  { name: 'First-time winners', description: 'Nobody wins twice', match: 'all', conditions: [{ kind: 'never_won', value: 0 }] },
  { name: 'Real buyers', description: 'Winners who have bought Raffs, not only bonuses', match: 'all', conditions: [{ kind: 'bought_min', value: 500 }] },
  { name: 'Settled in', description: 'Accounts at least a week old', match: 'all', conditions: [{ kind: 'account_days_min', value: 7 }] },
]

const COPY: Record<RulePurpose, { title: string; subtitle: string; applies: string; templates: Template[] }> = {
  entry: {
    title: 'Entry rules',
    subtitle: 'Conditions a player must meet to enter. Make a rule once, then tick it on any raffle in Who can enter.',
    applies: 'a change applies to them from the next entry. Tickets already bought stay valid.',
    templates: ENTRY_TEMPLATES,
  },
  win: {
    title: 'Winner rules',
    subtitle: 'Conditions a ticket owner must meet at the draw to win. A winning ticket whose owner falls short is passed over for the next one. Tick them on any raffle in Who can win.',
    applies: 'a change applies at their draw.',
    templates: WIN_TEMPLATES,
  },
}

const blank: Form = { name: '', description: '', match: 'all', conditions: [{ kind: 'drawn_raffles_min', value: '1' }], archived: false }
const toForm = (r: Pick<AdminEntryRule, 'name' | 'description' | 'match' | 'conditions'> & { archivedAt?: string | null }): Form => ({
  name: r.name,
  description: r.description,
  match: r.match,
  conditions: r.conditions.map((c) => ({ kind: c.kind, value: CONDITIONS[c.kind].numeric ? String(c.value) : '0' })),
  archived: !!r.archivedAt,
})
const toBody = (f: Form, purpose: RulePurpose): EntryRuleBody => ({
  name: f.name,
  description: f.description,
  match: f.match,
  purpose,
  conditions: f.conditions.map((c) => ({ kind: c.kind, value: CONDITIONS[c.kind].numeric ? Number(c.value || 0) : 0 })),
  archived: f.archived,
})

export function RulesManager({ canWrite, purpose = 'entry', className }: { canWrite: boolean; purpose?: RulePurpose; className?: string }) {
  const { rules: all, error } = useRules()
  const [editing, setEditing] = useState<Editing>(null)
  const [showArchived, setShowArchived] = useState(false)
  const rules = all?.filter((r) => r.purpose === purpose) ?? null
  const shown = (rules ?? []).filter((r) => showArchived || !r.archivedAt)
  const archived = (rules ?? []).filter((r) => r.archivedAt).length
  const copy = COPY[purpose]
  return (
    <Card
      className={className}
      title={copy.title}
      subtitle={copy.subtitle}
      actions={
        canWrite && (
          <Button size="sm" variant="solid" icon={<Plus size={14} />} onClick={() => setEditing({ id: null, form: blank })}>
            New rule
          </Button>
        )
      }
    >
      <Err message={error} />
      {editing && <RuleForm editing={editing} purpose={purpose} onClose={() => setEditing(null)} />}
      {!rules ? (
        <p className="text-[13px] text-neutral-600">Loading rules...</p>
      ) : shown.length === 0 ? (
        <p className="text-[13px] text-neutral-600">No rules yet.{canWrite ? ' Start with New rule; it offers ready-made ones to adjust.' : ''}</p>
      ) : (
        <ul className="grid gap-2">
          {shown.map((r) => (
            <li key={r.id} className="rounded-xl border border-black/10 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <b className="text-[13.5px]">{r.name}</b>
                <span className="text-[12px] font-semibold text-neutral-600">
                  used by {fmt(r.raffles)} raffle{r.raffles === 1 ? '' : 's'}
                </span>
                {r.archivedAt && <span className="text-[11px] font-semibold uppercase text-neutral-400">archived</span>}
                {canWrite && (
                  <Button size="sm" variant="ghost" className="ml-auto" icon={<Pencil size={13} />} onClick={() => setEditing({ id: r.id, form: toForm(r) })}>
                    Edit
                  </Button>
                )}
              </div>
              <p className="mt-1 text-[12px] text-neutral-700">{ruleSummary(r)}</p>
              {r.description && <p className="text-[11.5px] text-neutral-500">{r.description}</p>}
            </li>
          ))}
        </ul>
      )}
      {archived > 0 && (
        <button type="button" className="mt-2 text-[12px] font-semibold underline" onClick={() => setShowArchived(!showArchived)}>
          {showArchived ? 'Hide archived rules' : `Show ${archived} archived`}
        </button>
      )}
    </Card>
  )
}

function RuleForm({ editing, purpose, onClose }: { editing: NonNullable<Editing>; purpose: RulePurpose; onClose: () => void }) {
  const copy = COPY[purpose]
  const [form, setForm] = useState<Form>(editing.form)
  const action = useAction()
  const { byId } = useRules()
  const used = editing.id ? (byId.get(editing.id)?.raffles ?? 0) : 0
  const put = (patch: Partial<Form>) => setForm({ ...form, ...patch })
  const setCondition = (i: number, patch: Partial<Form['conditions'][number]>) => put({ conditions: form.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) })
  const free = CONDITION_KINDS.filter((k) => !form.conditions.some((c) => c.kind === k))
  const save = () =>
    void action
      .run(() => (editing.id ? adminCall<AdminEntryRule>('PUT', `/entry-rules/${editing.id}`, toBody(form, purpose)) : adminCall<AdminEntryRule>('POST', '/entry-rules', toBody(form, purpose))))
      .then((r) => {
        if (!r) return
        void reloadRules()
        onClose()
      })

  return (
    <div className="admin-in mb-3 grid gap-3 rounded-xl border-2 border-black p-3">
      <p className="text-[13px] font-bold">{editing.id ? `Edit "${editing.form.name}"` : purpose === 'win' ? 'New winner rule' : 'New entry rule'}</p>
      {!editing.id && (
        <div className="flex flex-wrap gap-1.5">
          <span className="self-center text-[11.5px] font-semibold text-neutral-500">Start from:</span>
          {copy.templates.map((t) => (
            <Button key={t.name} size="sm" variant="outline" onClick={() => setForm({ ...toForm(t), archived: false })}>
              {t.name}
            </Button>
          ))}
        </div>
      )}
      {used > 0 && <p className="rounded-lg bg-amber-100 px-3 py-2 text-[12px] font-semibold text-amber-900">Used by {fmt(used)} open or draft raffle{used === 1 ? '' : 's'}: {copy.applies} If any of them is open for entries, only a super admin can change the conditions.</p>}
      <Err message={action.error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" hint="Players see it, e.g. Regulars, First timers.">
          <TextInput value={form.name} maxLength={40} onChange={(e) => put({ name: e.target.value })} />
        </Field>
        <Field label="Note for admins">
          <TextInput value={form.description} maxLength={200} onChange={(e) => put({ description: e.target.value })} />
        </Field>
      </div>
      {form.conditions.length > 1 && (
        <Field label={purpose === 'win' ? 'To win, a ticket owner needs' : 'A player needs'} group>
          <Segmented<'all' | 'any'>
            size="sm"
            value={form.match}
            onChange={(v) => put({ match: v })}
            options={[
              { value: 'all', label: 'All of these' },
              { value: 'any', label: 'Any one of these' },
            ]}
          />
        </Field>
      )}
      <div className="grid gap-2">
        {form.conditions.map((c, i) => {
          const info = CONDITIONS[c.kind]
          return (
            <div key={c.kind} className="flex flex-wrap items-center gap-2 rounded-lg bg-neutral-50 p-2">
              {i > 0 && <span className="w-full text-[11px] font-bold uppercase tracking-wide text-neutral-500">{form.match === 'any' ? 'or' : 'and'}</span>}
              <Select aria-label="Condition" className="h-9 min-w-0 flex-1 text-[12.5px]" value={c.kind} onChange={(e) => setCondition(i, { kind: e.target.value as ConditionKind, value: CONDITIONS[e.target.value as ConditionKind].numeric ? c.value || '1' : '0' })}>
                {[c.kind, ...free].map((k) => (
                  <option key={k} value={k}>
                    {CONDITIONS[k].label}
                  </option>
                ))}
              </Select>
              {info.numeric && (
                <label className="flex items-center gap-1.5 text-[12px] text-neutral-600">
                  N =
                  <TextInput aria-label={`N (${info.unit ?? ''})`} inputMode="numeric" className="h-9 w-24" value={c.value} onChange={(e) => setCondition(i, { value: digits(e.target.value) })} />
                  {info.unit}
                </label>
              )}
              {form.conditions.length > 1 && (
                <IconButton label="Remove this condition" icon={<Trash2 size={13} />} onClick={() => put({ conditions: form.conditions.filter((_, j) => j !== i) })} />
              )}
            </div>
          )
        })}
        {free.length > 0 && form.conditions.length < 10 && (
          <Button size="sm" variant="ghost" icon={<Plus size={13} />} className="justify-self-start" onClick={() => put({ conditions: [...form.conditions, { kind: free[0] as ConditionKind, value: CONDITIONS[free[0] as ConditionKind].numeric ? '1' : '0' }] })}>
            Add a condition
          </Button>
        )}
      </div>
      <p className="text-[12px] text-neutral-600">
        <b>Reads as:</b> {ruleSummary(toBody(form, purpose))}
      </p>
      {editing.id && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-[12px] text-neutral-600">Archived: hidden from choices; raffles already using it keep it.</span>
          <Switch checked={form.archived} onChange={(v) => put({ archived: v })} label="Archived" />
        </div>
      )}
      <div className="flex gap-2">
        <Button variant="solid" busy={action.busy} disabled={form.name.trim().length < 2 || !form.conditions.length} onClick={save}>
          {editing.id ? 'Save rule' : 'Create rule'}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
