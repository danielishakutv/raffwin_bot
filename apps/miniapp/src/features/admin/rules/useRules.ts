/**
 * The entry rules list, loaded once and shared by the raffle editor and the
 * rules manager. reloadRules() after any change.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { AdminEntryRule } from '@raffwin/shared/admin-types'
import { errorMessage } from '@/api/errors'
import { adminCall } from '../adminSession'

type State = { rules: AdminEntryRule[] | null; error: string | null }
let state: State = { rules: null, error: null }
let pending: Promise<void> | null = null
const listeners = new Set<() => void>()
const publish = (next: State) => {
  state = next
  listeners.forEach((l) => l())
}

export function reloadRules(): Promise<void> {
  if (pending) return pending
  pending = adminCall<AdminEntryRule[]>('GET', '/entry-rules')
    .then((rules) => publish({ rules, error: null }))
    .catch((e: unknown) => {
      console.warn('[admin] entry rules did not load', e)
      publish({ rules: state.rules, error: errorMessage(e) })
    })
    .finally(() => {
      pending = null
    })
  return pending
}

export function useRules(): State & { byId: Map<string, AdminEntryRule> } {
  const snap = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state,
  )
  useEffect(() => {
    if (!state.rules && !state.error) void reloadRules()
  }, [])
  const byId = useMemo(() => new Map((snap.rules ?? []).map((r) => [r.id, r])), [snap.rules])
  return { ...snap, byId }
}
