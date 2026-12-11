/**
 * Player detail > Tags: tap tags on or off, then save with a reason (kept in
 * the audit log). Adding a tag that keeps a player out of raffles says so.
 */
import { useState } from 'react'
import { Check as CheckIcon } from 'lucide-react'
import type { AdminUserDetail } from '@raffwin/shared/admin-types'
import { cn } from '@/components/ui/cn'
import { adminCall } from '../adminSession'
import { askText } from '../ask'
import { useAction } from '../hooks'
import { Button, Card, Err, Notice } from '../ui'
import { TagChip } from './TagChip'
import { reloadTags, useTags } from './useTags'

export function PlayerTags({ d, canTag, canBlock, onChanged }: { d: AdminUserDetail; canTag: boolean; canBlock: boolean; onChanged: () => void }) {
  const { tags, error, byId } = useTags()
  const saved = d.user.tagIds
  const [picked, setPicked] = useState<string[] | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const action = useAction()
  const current = picked ?? saved
  const dirty = picked !== null && (picked.length !== saved.length || picked.some((id) => !saved.includes(id)))
  const blocked = saved.some((id) => byId.get(id)?.blocksEntries && !byId.get(id)?.archivedAt)
  const choices = (tags ?? []).filter((t) => !t.archivedAt || saved.includes(t.id))

  const toggle = (id: string) => {
    setDone(null)
    setPicked(current.includes(id) ? current.filter((x) => x !== id) : [...current, id])
  }
  const save = async () => {
    if (!picked) return
    const added = picked.filter((id) => !saved.includes(id)).map((id) => byId.get(id))
    const blocks = added.some((t) => t?.blocksEntries)
    const reason = await askText(
      blocks ? 'Why keep this player out of raffles? (recorded in the audit log; tickets they already hold stay valid)' : 'Why? (recorded in the audit log)',
      { confirm: 'Save tags', danger: blocks },
    )
    if (!reason) return
    const r = await action.run(() => adminCall<{ tagIds: string[] }>('PUT', `/users/${d.user.id}/tags`, { tagIds: picked, reason }))
    if (!r) return
    setPicked(null)
    setDone('Tags saved.')
    void reloadTags()
    onChanged()
  }

  return (
    <Card
      title="Tags"
      subtitle={canTag ? 'Tap to add or remove, then save.' : 'Only some admins can change tags.'}
      actions={blocked && <span className="rounded-full bg-red-600 px-2 py-0.5 text-[11px] font-bold text-white">Cannot enter raffles</span>}
    >
      <Err message={error ?? action.error} />
      {done && (
        <Notice tone="success" className="mb-2" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      {!tags ? (
        <p className="text-[13px] text-neutral-600">Loading tags...</p>
      ) : !canTag ? (
        <div className="flex flex-wrap gap-1.5">
          {saved.length === 0 ? <span className="text-[13px] text-neutral-600">No tags.</span> : saved.map((id) => byId.get(id)).map((t) => t && <TagChip key={t.id} tag={t} />)}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5">
            {choices.map((t) => {
              const on = current.includes(t.id)
              // Blocking tags are a block by another name: only admins who can suspend change them
              const locked = t.blocksEntries && !canBlock
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={on}
                  disabled={locked}
                  title={locked ? 'Only admins who can suspend players change this tag' : undefined}
                  onClick={() => toggle(t.id)}
                  className={cn('inline-flex items-center gap-1 rounded-full transition-opacity disabled:cursor-not-allowed', on ? 'opacity-100' : 'opacity-45 hover:opacity-80', locked && 'hover:opacity-45')}
                >
                  <span className={cn('flex h-4 w-4 items-center justify-center rounded-full border', on ? 'border-black bg-black text-white' : 'border-black/30 bg-white')}>
                    {on && <CheckIcon size={10} strokeWidth={3.5} />}
                  </span>
                  <TagChip tag={t} />
                </button>
              )
            })}
          </div>
          {dirty && (
            <div className="admin-in mt-3 flex gap-2">
              <Button size="sm" variant="solid" busy={action.busy} onClick={() => void save()}>
                Save tags
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPicked(null)}>
                Undo
              </Button>
            </div>
          )}
        </>
      )}
    </Card>
  )
}
