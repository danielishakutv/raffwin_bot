/**
 * Pick a registered player from a search, in the admin's own sheet. Used to
 * set who referred a player: no typing a username from memory.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import type { AdminUserSummary } from '@raffwin/shared/admin-types'
import { cn } from '@/components/ui/cn'
import { fmt, useLoad } from './hooks'
import { Badge, Button, Err, TextInput } from './ui'

export function PlayerPickDialog({
  title,
  note,
  excludeId,
  onPick,
  onCancel,
}: {
  title: string
  note?: string
  /** The player being edited: never offered */
  excludeId?: string
  onPick: (p: AdminUserSummary) => void
  onCancel: () => void
}) {
  const id = useId()
  const [typed, setTyped] = useState('')
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(typed.trim()), 250)
    return () => window.clearTimeout(t)
  }, [typed])
  useEffect(() => {
    const t = window.setTimeout(() => inputRef.current?.focus(), 60)
    return () => window.clearTimeout(t)
  }, [])
  const { data, error, busy } = useLoad<AdminUserSummary[]>(`/users?q=${encodeURIComponent(query)}`)
  // Registered players only: an account that never finished sign-up cannot refer anyone
  const list = (data ?? []).filter((p) => p.signedUpAt && p.id !== excludeId)

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4" role="dialog" aria-modal aria-labelledby={id}>
      <button type="button" aria-label="Cancel" className="admin-fade absolute inset-0 bg-black/40" onClick={onCancel} />
      <div
        className="admin-sheet relative flex max-h-[85dvh] w-full max-w-md flex-col rounded-t-2xl bg-white p-4 pb-[max(16px,env(safe-area-inset-bottom))] shadow-[0_-10px_40px_rgba(0,0,0,0.25)] sm:rounded-2xl sm:pb-4"
        onKeyDown={(e) => e.key === 'Escape' && onCancel()}
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-black/15 sm:hidden" />
        <p id={id} className="text-[14.5px] font-bold leading-snug">
          {title}
        </p>
        {note && <p className="mt-0.5 text-[12px] leading-snug text-neutral-600">{note}</p>}
        <div className="relative mt-3">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
          <TextInput ref={inputRef} className="pl-9" placeholder="Search username, name, phone or Telegram id" value={typed} onChange={(e) => setTyped(e.target.value)} />
        </div>
        <Err className="mt-2" message={error} />
        <ul className="-mx-1 mt-2 min-h-[8rem] flex-1 overflow-y-auto px-1" aria-busy={busy}>
          {!data ? (
            <li className="py-6 text-center text-[13px] text-neutral-500">Loading players...</li>
          ) : list.length === 0 ? (
            <li className="py-6 text-center text-[13px] text-neutral-500">{query ? `No registered player matches "${query}".` : 'No registered players yet.'}</li>
          ) : (
            list.map((p) => {
              const usable = p.status === 'active'
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    disabled={!usable}
                    onClick={() => onPick(p)}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors',
                      usable ? 'hover:bg-neutral-100 focus:bg-neutral-100 focus:outline-none' : 'cursor-not-allowed opacity-50',
                    )}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13.5px] font-semibold">{p.username ? `@${p.username}` : <span className="text-neutral-500">no username</span>}</span>
                      <span className="block truncate text-[11.5px] text-neutral-600">
                        {[p.fullName, `id ${p.telegramId}`, `${fmt(p.balance)} Raffs`].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    {!usable && <Badge tone="muted">{p.status}</Badge>}
                  </button>
                </li>
              )
            })
          )}
        </ul>
        {data && data.length >= 100 && <p className="mt-1 text-[11.5px] text-neutral-500">Showing the newest 100: search to narrow it down.</p>}
        <div className="mt-3 flex justify-end">
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    </div>
  )
}
