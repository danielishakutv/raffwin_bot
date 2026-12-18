/**
 * The open raffles for visitors (GET /v1/public/raffles, cached 5 s by the
 * server). Shared by the landing page and the public /raffles pages, so
 * opening a card after the landing costs no second request.
 */
import { useCallback, useEffect, useState } from 'react'
import type { PublicRaffle } from '@raffwin/shared'
import { getPublicRaffle, getPublicRaffles } from '@/api/public'
import { errorMessage, isApiError } from '@/api/errors'
import { formatCountdown, formatDateTime } from '@/services/format'

/** A list this fresh is shown as it is; older, it is shown and fetched again behind it */
const FRESH_MS = 30_000

let cache: { at: number; raffles: PublicRaffle[] } | null = null

export type PublicListState =
  | { status: 'loading'; raffles: null; error: null }
  | { status: 'ready'; raffles: PublicRaffle[]; error: null }
  | { status: 'error'; raffles: PublicRaffle[] | null; error: string }

export function usePublicRaffles(): PublicListState & { reload: () => void } {
  const [state, setState] = useState<PublicListState>(() =>
    cache ? { status: 'ready', raffles: cache.raffles, error: null } : { status: 'loading', raffles: null, error: null },
  )

  const reload = useCallback(() => {
    let live = true
    setState((s) => (s.raffles ? s : { status: 'loading', raffles: null, error: null }))
    getPublicRaffles()
      .then((raffles) => {
        cache = { at: Date.now(), raffles }
        if (live) setState({ status: 'ready', raffles, error: null })
      })
      .catch((error: unknown) => {
        console.warn('[landing] could not load the open raffles', error)
        // Keep showing what was already on screen, with the reason it could not be refreshed
        if (live) setState((s) => ({ status: 'error', raffles: s.raffles, error: errorMessage(error) }))
      })
    return () => {
      live = false
    }
  }, [])

  useEffect(() => {
    if (cache && Date.now() - cache.at < FRESH_MS) return
    return reload()
  }, [reload])

  return { ...state, reload }
}

export type PublicRaffleState = { status: 'loading' } | { status: 'ready'; raffle: PublicRaffle } | { status: 'missing' } | { status: 'error'; error: string }

/** One raffle: from the list already loaded when it is there, then fresh from the server */
export function usePublicRaffle(id: string): PublicRaffleState & { reload: () => void } {
  const known = cache?.raffles.find((r) => r.id === id)
  const [state, setState] = useState<PublicRaffleState>(() => (known ? { status: 'ready', raffle: known } : { status: 'loading' }))
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let live = true
    getPublicRaffle(id)
      .then((raffle) => {
        if (live) setState({ status: 'ready', raffle })
      })
      .catch((error: unknown) => {
        if (!live) return
        if (isApiError(error, 'NOT_FOUND')) {
          setState({ status: 'missing' })
          return
        }
        console.warn('[landing] could not load the raffle', id, error)
        setState((s) => (s.status === 'ready' ? s : { status: 'error', error: errorMessage(error) }))
      })
    return () => {
      live = false
    }
  }, [id, attempt])

  return { ...state, reload: () => setAttempt((n) => n + 1) }
}

/* Status --------------------------------------------------------------------------- */

export type PublicStatus = 'open' | 'closing_soon' | 'drawing' | 'drawn'

const CLOSING_SOON_MS = 24 * 60 * 60 * 1000

/** Same rule as the signed-in deck (data/raffleStatus.ts), for the card data a visitor gets */
export function publicStatus(raffle: Pick<PublicRaffle, 'drawnAt' | 'deadline'>, now: number): PublicStatus {
  if (raffle.drawnAt) return 'drawn'
  const left = new Date(raffle.deadline).getTime() - now
  if (left <= 0) return 'drawing'
  return left <= CLOSING_SOON_MS ? 'closing_soon' : 'open'
}

/**
 * The public list carries recently drawn raffles too (their winners are
 * public). A visitor must never read a finished raffle as one they can still
 * enter, so the pages show them apart: `live` (not yet drawn, soonest draw
 * first) and `drawn` (most recent draw first).
 */
export function splitPublic(raffles: readonly PublicRaffle[]): { live: PublicRaffle[]; drawn: PublicRaffle[] } {
  const live = raffles.filter((r) => !r.drawnAt)
  const drawn = raffles.filter((r) => r.drawnAt)
  live.sort((a, b) => new Date(a.deadline).getTime() - new Date(b.deadline).getTime())
  drawn.sort((a, b) => new Date(b.drawnAt as string).getTime() - new Date(a.drawnAt as string).getTime())
  return { live, drawn }
}

/** When it draws, in words a visitor reads at a glance */
export function drawLine(raffle: PublicRaffle, now: number): string {
  const status = publicStatus(raffle, now)
  if (status === 'drawn') return 'Drawn'
  if (status === 'drawing') return 'Drawing now'
  if (status === 'closing_soon') return `Draws in ${formatCountdown(new Date(raffle.deadline).getTime() - now)}`
  return `Draws ${formatDateTime(raffle.deadline)}`
}
