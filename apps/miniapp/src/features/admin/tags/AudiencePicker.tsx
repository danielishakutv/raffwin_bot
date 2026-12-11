/**
 * Raffle editor > Who can enter: everyone, or only players with some tags;
 * and tags that may never enter; entry rules; and winner rules, checked at the
 * draw. Shows how many players can enter now.
 */
import { useEffect, useState } from 'react'
import type { Audience } from '@raffwin/shared'
import type { AdminTag } from '@raffwin/shared/admin-types'
import { errorMessage } from '@/api/errors'
import { cn } from '@/components/ui/cn'
import { adminCall } from '../adminSession'
import { fmt } from '../hooks'
import { Err, Field, Segmented } from '../ui'
import { ruleSummary, type RulePurpose } from '@raffwin/shared'
import { RulesManager } from '../rules/RulesManager'
import { useRules } from '../rules/useRules'
import { TagChip } from './TagChip'
import { useTags } from './useTags'

export function AudiencePicker({ value, onChange }: { value: Audience; onChange: (a: Audience) => void }) {
  const { tags, error } = useTags()
  const [only, setOnly] = useState(value.include.length > 0)
  const [count, setCount] = useState<{ players: number; total: number } | null>(null)
  const [countError, setCountError] = useState<string | null>(null)
  const key = JSON.stringify(value)

  // Debounced: a run of taps asks once
  useEffect(() => {
    const audience = JSON.parse(key) as Audience
    let live = true
    const t = window.setTimeout(() => {
      adminCall<{ players: number; total: number }>('POST', '/tags/audience-count', audience)
        .then((c) => {
          if (!live) return
          setCount(c)
          setCountError(null)
        })
        .catch((e: unknown) => {
          if (live) setCountError(`Could not count players: ${errorMessage(e)}`)
        })
    }, 350)
    return () => {
      live = false
      window.clearTimeout(t)
    }
  }, [key])

  // Blocking tags already keep their players out of every raffle; no need to offer them here
  const usable = (tags ?? []).filter((t) => !t.blocksEntries && (!t.archivedAt || value.include.includes(t.id) || value.exclude.includes(t.id)))
  const flip = (list: 'include' | 'exclude', id: string) => {
    const other = list === 'include' ? 'exclude' : 'include'
    const has = value[list].includes(id)
    onChange({ ...value, [list]: has ? value[list].filter((x) => x !== id) : [...value[list], id], [other]: value[other].filter((x) => x !== id) } as Audience)
  }
  const chips = (list: 'include' | 'exclude', items: AdminTag[]) => (
    <div className="flex flex-wrap gap-1.5">
      {items.length === 0 && <span className="text-[12.5px] text-neutral-500">No tags yet. Make them in Players &gt; Tags.</span>}
      {items.map((t) => {
        const on = value[list].includes(t.id)
        return (
          <button
            key={t.id}
            type="button"
            aria-pressed={on}
            onClick={() => flip(list, t.id)}
            className={cn('rounded-full transition-opacity', on ? 'opacity-100 ring-2 ring-black ring-offset-1' : 'opacity-45 hover:opacity-80')}
          >
            <TagChip tag={t} />
          </button>
        )
      })}
    </div>
  )

  const publicNames = value.include.map((id) => tags?.find((t) => t.id === id)).filter((t): t is AdminTag => !!t?.public)

  return (
    <div className="grid gap-3">
      <Err message={error} />
      <Field label="Who can enter" group>
        <Segmented<'all' | 'only'>
          size="sm"
          value={only ? 'only' : 'all'}
          onChange={(v) => {
            setOnly(v === 'only')
            if (v === 'all') onChange({ ...value, include: [] })
          }}
          options={[
            { value: 'all', label: 'Every player' },
            { value: 'only', label: 'Only players with a tag' },
          ]}
        />
      </Field>
      {only && (
        <Field label="Players with any of these tags" group hint={publicNames.length ? `Players see "For ${publicNames.map((t) => t.name).join(' or ')} players".` : 'Players see "Not open to your account" if they cannot enter (these tag names are private).'}>
          {chips('include', usable)}
        </Field>
      )}
      <Field label="Never these tags" group hint='Optional. Players with "No raffles" are always kept out.'>
        {chips('exclude', usable)}
      </Field>
      <RuleToggles
        purpose="entry"
        label="Entry rules"
        hint="Optional. A player must meet every rule ticked here to enter. Players see what each needs and how far they are."
        ids={value.rules}
        onChange={(rules) => onChange({ ...value, rules })}
      />
      <RuleToggles
        purpose="win"
        label="Who can win"
        hint="Optional. Checked at the draw: a winning ticket whose owner does not meet every rule ticked here is passed over for the next ticket. Players see these before they enter. If nobody who entered meets them, everyone is refunded."
        ids={value.winRules}
        onChange={(winRules) => onChange({ ...value, winRules })}
      />
      <p className="rounded-lg bg-neutral-50 px-3 py-2.5 text-[12.5px]">
        {countError ? (
          countError
        ) : count ? (
          <>
            <span className="font-bold">{fmt(count.players)}</span> of {fmt(count.total)} active players can enter right now.
            {count.players === 0 && <span className="font-semibold text-red-700"> Nobody can enter: check the tags.</span>}
          </>
        ) : (
          'Counting players...'
        )}
      </p>
    </div>
  )
}

/** Tick reusable rules of one kind (entry or winner) on a raffle, with the manager a tap away */
function RuleToggles({ purpose, label, hint, ids, onChange }: { purpose: RulePurpose; label: string; hint: string; ids: string[]; onChange: (ids: string[]) => void }) {
  const { rules: all, error } = useRules()
  const [managing, setManaging] = useState(false)
  const rules = all?.filter((r) => r.purpose === purpose) ?? null
  return (
    <>
      <Field
        label={label}
        group
        aside={
          <button type="button" className="font-semibold text-black underline" onClick={() => setManaging(!managing)}>
            {managing ? 'Done' : 'Make or edit rules'}
          </button>
        }
        hint={hint}
      >
        <Err message={error} />
        <div className="grid gap-1.5">
          {(rules ?? [])
            .filter((r) => !r.archivedAt || ids.includes(r.id))
            .map((r) => {
              const on = ids.includes(r.id)
              return (
                <button
                  key={r.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => onChange(on ? ids.filter((x) => x !== r.id) : [...ids, r.id])}
                  className={cn('rounded-lg border px-3 py-2 text-left transition-colors', on ? 'border-black bg-black text-white' : 'border-black/15 hover:border-black/40')}
                >
                  <span className="block text-[12.5px] font-bold">{r.name}</span>
                  <span className={cn('block text-[11.5px]', on ? 'text-white/80' : 'text-neutral-600')}>{ruleSummary(r)}</span>
                </button>
              )
            })}
          {rules && rules.filter((r) => !r.archivedAt).length === 0 && <span className="text-[12.5px] text-neutral-500">No rules yet: make one with "Make or edit rules".</span>}
        </div>
      </Field>
      {managing && <RulesManager canWrite purpose={purpose} />}
    </>
  )
}
