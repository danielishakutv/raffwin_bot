/**
 * Whether this player may enter a raffle: the tags on their profile, then the raffle's entry rules
 * measured against their numbers. The server checks again on entry; this only spares a pointless tap.
 */
import {
  canEnter,
  conditionText,
  ineligibleText,
  meetsCondition,
  meetsRule,
  unmetText,
  type EntryCondition,
  type EntryRule,
  type Eligibility,
  type PlayerStats,
} from '@raffwin/shared'
import type { Raffle } from '@/data/types'
import { useAppStore } from '@/store/useAppStore'

const OPEN: Eligibility = { ok: true }

/** conditionText, as the player screens show it (one place to change the wording for players) */
export function playerConditionText(c: EntryCondition, s?: PlayerStats): string {
  return conditionText(c, s)
}

/** unmetText, as the player screens show it */
export function playerUnmetText(rules: EntryRule[], s: PlayerStats, lead?: string): string {
  return unmetText(rules, s, lead)
}

/**
 * The player's numbers as the server will measure them for this raffle: the live balance from the
 * wallet, and raffle counts that leave out this raffle (the server does the same, so entering more
 * tickets in a raffle you are already in never trips "at most N raffles").
 */
export function useRuleStats(raffle: Raffle | null): PlayerStats | null {
  const profile = useAppStore((s) => s.profile)
  const balance = useAppStore((s) => s.balance)
  const inThis = useAppStore((s) => !!raffle && s.entries.some((e) => e.raffleId === raffle.id))
  if (!profile?.stats) return null
  const s = profile.stats
  return { ...s, balance, raffles: Math.max(0, s.raffles - (inThis ? 1 : 0)) }
}

export function useEligibility(raffle: Raffle | null): { ok: boolean; text: string } {
  const profile = useAppStore((s) => s.profile)
  const stats = useRuleStats(raffle)
  // No profile yet (still loading): let the server decide
  const e = raffle && profile ? canEnter(raffle.audience ?? { include: [], exclude: [], rules: [] }, profile.tagIds ?? [], !!profile.rafflesBlocked) : OPEN
  if (!e.ok) return { ok: false, text: ineligibleText(e, raffle?.audience) }
  const rules = raffle?.audience?.rules ?? []
  if (!rules.length || !stats) return { ok: true, text: '' }
  const unmet = playerUnmetText(rules, stats)
  return unmet ? { ok: false, text: unmet } : { ok: true, text: '' }
}

/** One rule as the player sees it: each condition, whether it is met, and how far along they are */
export interface RuleView {
  rule: EntryRule
  met: boolean
  conditions: { condition: EntryCondition; met: boolean }[]
}

export function ruleViews(rules: EntryRule[], stats: PlayerStats | null): RuleView[] {
  return rules.map((rule) => ({
    rule,
    met: stats ? meetsRule(rule, stats) : false,
    conditions: rule.conditions.map((condition) => ({ condition, met: stats ? meetsCondition(condition, stats) : false })),
  }))
}

/** "For VIP players": only tags the admin made public are named */
export function audienceLabel(raffle: Raffle): string | null {
  const names = (raffle.audience?.include ?? []).map((t) => t.name).filter((n): n is string => !!n)
  if (names.length) return `For ${names.join(' or ')} players`
  if (raffle.audience?.rules?.length) return 'Entry conditions apply'
  return raffle.audience?.winRules?.length ? 'Winner conditions apply' : null
}
