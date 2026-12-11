/**
 * Player tags and who may enter a raffle (11 Dec).
 *
 * Admins put tags on players ("Player" on everyone by default, "VIP",
 * "Staff"...). A raffle is open to everyone, or only to players with at
 * least one of its `include` tags; players with any of its `exclude` tags
 * never may. A tag that blocks entries ("No raffles") keeps its players out
 * of every raffle. Tickets already bought stay valid whatever changes later.
 */

import type { EntryRule } from './entry-rules'

export const TAG_COLORS = ['slate', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'] as const
export type TagColor = (typeof TAG_COLORS)[number]

/** Built-in tags: 'default' is given to every new player, 'blocked' keeps its players out of every raffle */
export type SystemTag = 'default' | 'blocked'

export interface Audience {
  /** Empty = every player; otherwise players with at least one of these tags */
  include: string[]
  /** Players with any of these tags may not enter */
  exclude: string[]
  /** Entry rules (entry-rules.ts) the player must meet, every one */
  rules: string[]
  /**
   * Winner rules (purpose 'win'), every one met at the draw: a winning ticket whose
   * owner falls short is passed over for the next ticket in the same seeded order
   */
  winRules: string[]
}

export const EVERYONE: Audience = { include: [], exclude: [], rules: [], winRules: [] }

/** A raffle's audience as players see it: names only for tags the admin made public */
export interface PublicAudience {
  include: { id: string; name: string | null }[]
  exclude: string[]
  /** Entry rules in full: players see what each needs */
  rules: EntryRule[]
  /** Winner rules in full: what a ticket's owner must meet at the draw to win with it */
  winRules: EntryRule[]
}

export type Eligibility = { ok: true } | { ok: false; reason: 'blocked' | 'not_included' | 'excluded' }

export function audienceOf(value: unknown): Audience {
  const v = (value ?? {}) as Partial<Audience>
  const ids = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : [])
  return { include: ids(v.include), exclude: ids(v.exclude), rules: ids(v.rules), winRules: ids(v.winRules) }
}

/** Whether a player with these tags may enter a raffle with this audience */
export function canEnter(audience: Pick<Audience, 'exclude'> & { include: (string | { id: string })[] }, tagIds: readonly string[], blocked: boolean): Eligibility {
  if (blocked) return { ok: false, reason: 'blocked' }
  const mine = new Set(tagIds)
  if (audience.exclude.some((id) => mine.has(id))) return { ok: false, reason: 'excluded' }
  const include = audience.include.map((t) => (typeof t === 'string' ? t : t.id))
  if (include.length && !include.some((id) => mine.has(id))) return { ok: false, reason: 'not_included' }
  return { ok: true }
}

/** What a player is told when they cannot enter */
export function ineligibleText(e: Eligibility, audience?: PublicAudience): string {
  if (e.ok) return ''
  if (e.reason === 'blocked') return 'Your account cannot enter raffles right now. Send /paysupport to the bot if you think this is a mistake.'
  const names = (audience?.include ?? []).map((t) => t.name).filter((n): n is string => !!n)
  if (e.reason === 'not_included' && names.length) return `This raffle is only for ${names.join(' or ')} players.`
  return 'This raffle is not open to your account.'
}
