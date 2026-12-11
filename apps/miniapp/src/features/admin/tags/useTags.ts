/**
 * The tag list, loaded once and shared by every admin screen that shows tags
 * (players list and detail, the tag manager, the raffle editor). reloadTags()
 * after any change.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { AdminTag } from '@raffwin/shared/admin-types'
import { errorMessage } from '@/api/errors'
import { adminCall } from '../adminSession'

type State = { tags: AdminTag[] | null; error: string | null }
let state: State = { tags: null, error: null }
let pending: Promise<void> | null = null
const listeners = new Set<() => void>()
const publish = (next: State) => {
  state = next
  listeners.forEach((l) => l())
}

export function reloadTags(): Promise<void> {
  if (pending) return pending
  pending = adminCall<AdminTag[]>('GET', '/tags')
    .then((tags) => publish({ tags, error: null }))
    .catch((e: unknown) => {
      console.warn('[admin] tags did not load', e)
      publish({ tags: state.tags, error: errorMessage(e) })
    })
    .finally(() => {
      pending = null
    })
  return pending
}

export function useTags(): State & { byId: Map<string, AdminTag> } {
  const snap = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state,
  )
  useEffect(() => {
    if (!state.tags && !state.error) void reloadTags()
  }, [])
  const byId = useMemo(() => new Map((snap.tags ?? []).map((t) => [t.id, t])), [snap.tags])
  return { ...snap, byId }
}
