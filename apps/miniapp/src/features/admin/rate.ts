/**
 * This hour's Raff rate and the base, loaded once for the whole admin and
 * refreshed when the hour's quote runs out. Every money field shows its value
 * in the other unit with these (see Equiv.tsx).
 */
import { useEffect, useSyncExternalStore } from 'react'
import type { AdminRate } from '@raffwin/shared/admin-types'
import { errorMessage } from '@/api/errors'
import { adminCall } from './adminSession'

type RateState = { rate: AdminRate | null; error: string | null }

let state: RateState = { rate: null, error: null }
let pending = false
const listeners = new Set<() => void>()

const publish = (next: RateState) => {
  state = next
  listeners.forEach((l) => l())
}

function load() {
  if (pending) return
  pending = true
  adminCall<AdminRate>('GET', '/rate')
    .then((rate) => publish({ rate, error: null }))
    .catch((e: unknown) => {
      console.warn('[admin] the Raff rate did not load', e)
      publish({ rate: state.rate, error: errorMessage(e) })
    })
    .finally(() => {
      pending = false
    })
}

const stale = () => !state.rate || new Date(state.rate.expiresAt).getTime() <= Date.now()

export function useAdminRate(): RateState {
  const snap = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state,
  )
  useEffect(() => {
    if (stale() && !state.error) load()
    // Next hour's quote, a few seconds after this one runs out
    const ms = state.rate ? new Date(state.rate.expiresAt).getTime() - Date.now() + 5_000 : 60_000
    const id = window.setTimeout(load, Math.max(5_000, ms))
    return () => window.clearTimeout(id)
  }, [snap.rate])
  return snap
}
