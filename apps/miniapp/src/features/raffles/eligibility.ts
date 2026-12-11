/**
 * Whether this player may enter a raffle, from the tags on their profile.
 * The server checks again on entry; this only spares a pointless tap.
 */
import { canEnter, ineligibleText, type Eligibility } from '@raffwin/shared'
import type { Raffle } from '@/data/types'
import { useAppStore } from '@/store/useAppStore'

const OPEN: Eligibility = { ok: true }

export function useEligibility(raffle: Raffle | null): { ok: boolean; text: string } {
  const profile = useAppStore((s) => s.profile)
  // No profile yet (still loading): let the server decide
  const e = raffle && profile ? canEnter(raffle.audience ?? { include: [], exclude: [] }, profile.tagIds ?? [], !!profile.rafflesBlocked) : OPEN
  return { ok: e.ok, text: ineligibleText(e, raffle?.audience) }
}

/** "For VIP players": only tags the admin made public are named */
export function audienceLabel(raffle: Raffle): string | null {
  const names = (raffle.audience?.include ?? []).map((t) => t.name).filter((n): n is string => !!n)
  return names.length ? `For ${names.join(' or ')} players` : null
}
