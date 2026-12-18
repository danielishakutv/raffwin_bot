/**
 * Entry rules (owner, 11 Dec): named, reusable conditions a player must meet
 * to enter a raffle, e.g. "Regulars" = entered 3 drawn raffles AND holds 500
 * Raffs. An admin builds a rule from the conditions below, with their own
 * numbers, and ticks it on any raffle; a raffle with several rules needs
 * every one of them. Checked when entering (under the player's lock) and
 * for raffle alerts; players see what each needs and how far they are.
 *
 * Counts of raffles never include the raffle being entered, so "first
 * timers" (entered at most 0 raffles) can still buy a second ticket.
 */

export const CONDITION_KINDS = [
  'drawn_raffles_min',
  'raffles_min',
  'raffles_max',
  'balance_min',
  'bought_min',
  'account_days_min',
  'referrals_min',
  'phone_verified',
  'kyc_complete',
  'never_won',
] as const
export type ConditionKind = (typeof CONDITION_KINDS)[number]

export interface EntryCondition {
  kind: ConditionKind
  /** The number for kinds that take one; 0 for yes/no kinds */
  value: number
}

export type RuleMatch = 'all' | 'any'

/**
 * entry: checked when a player enters (raffle "Who can enter").
 * win: checked at the draw for each winning ticket's owner (raffle "Who can win");
 * a ticket whose owner falls short is passed over. The two lists are kept apart.
 */
export const RULE_PURPOSES = ['entry', 'win'] as const
export type RulePurpose = (typeof RULE_PURPOSES)[number]

/** A rule as players and the entry check see it */
export interface EntryRule {
  id: string
  name: string
  /** all: every condition; any: at least one */
  match: RuleMatch
  conditions: EntryCondition[]
}

/** What the conditions are measured against, for one player (raffle counts leave out the raffle being entered) */
export interface PlayerStats {
  /** Raffles entered */
  raffles: number
  /** Raffles entered that have been drawn */
  drawnRaffles: number
  /** Raffs held now, before paying for the entry */
  balance: number
  /** Raffs bought in total (sales site and vouchers) */
  bought: number
  /** Whole days since signing up */
  accountDays: number
  /** Players they brought in who signed up */
  referrals: number
  phoneVerified: boolean
  kycComplete: boolean
  /** Prizes won in raffle draws */
  wins: number
}

interface KindInfo {
  /** The admin's label, with N for the number */
  label: string
  /** Takes a number */
  numeric: boolean
  /** The number's unit in the editor */
  unit?: string
  /** For players: what is needed */
  need: (n: number) => string
  /** For players: where they stand, or null for yes/no kinds */
  have?: (s: PlayerStats) => string
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-NG')} ${n === 1 ? one : many}`

export const CONDITIONS: Record<ConditionKind, KindInfo> = {
  drawn_raffles_min: {
    label: 'Has taken part in at least N raffle draws',
    numeric: true,
    unit: 'draws',
    need: (n) => `Take part in at least ${plural(n, 'raffle draw')}`,
    have: (s) => `you have ${s.drawnRaffles.toLocaleString('en-NG')}`,
  },
  raffles_min: {
    label: 'Has entered at least N raffles',
    numeric: true,
    unit: 'raffles',
    need: (n) => `Enter at least ${plural(n, 'other raffle')}`,
    have: (s) => `you have ${s.raffles.toLocaleString('en-NG')}`,
  },
  raffles_max: {
    label: 'Has entered at most N raffles (new players)',
    numeric: true,
    unit: 'raffles',
    need: (n) => (n === 0 ? 'Only for players entering their first raffle' : `Only for players who have entered ${plural(n, 'other raffle')} or fewer`),
    have: (s) => `you have entered ${s.raffles.toLocaleString('en-NG')}`,
  },
  balance_min: {
    label: 'Holds at least N Raffs',
    numeric: true,
    unit: 'Raffs',
    need: (n) => `Hold at least ${n.toLocaleString('en-NG')} Raffs`,
    have: (s) => `you hold ${s.balance.toLocaleString('en-NG')}`,
  },
  bought_min: {
    label: 'Has bought at least N Raffs in total',
    numeric: true,
    unit: 'Raffs',
    need: (n) => `Buy at least ${n.toLocaleString('en-NG')} Raffs in total`,
    have: (s) => `you have bought ${s.bought.toLocaleString('en-NG')}`,
  },
  account_days_min: {
    label: 'Signed up at least N days ago',
    numeric: true,
    unit: 'days',
    need: (n) => `Have an account at least ${plural(n, 'day')} old`,
    have: (s) => `yours is ${plural(s.accountDays, 'day')} old`,
  },
  referrals_min: {
    label: 'Has invited at least N players who joined',
    numeric: true,
    unit: 'players',
    need: (n) => `Invite at least ${plural(n, 'friend')} who join`,
    have: (s) => `you have ${s.referrals.toLocaleString('en-NG')}`,
  },
  phone_verified: { label: 'Has a verified phone number', numeric: false, need: () => 'Add and verify your phone number in Profile' },
  kyc_complete: { label: 'Has completed verification (KYC)', numeric: false, need: () => 'Complete your verification in Profile' },
  never_won: { label: 'Has never won a prize', numeric: false, need: () => 'Only for players who have not won a prize yet' },
}

export function meetsCondition(c: EntryCondition, s: PlayerStats): boolean {
  switch (c.kind) {
    case 'drawn_raffles_min':
      return s.drawnRaffles >= c.value
    case 'raffles_min':
      return s.raffles >= c.value
    case 'raffles_max':
      return s.raffles <= c.value
    case 'balance_min':
      return s.balance >= c.value
    case 'bought_min':
      return s.bought >= c.value
    case 'account_days_min':
      return s.accountDays >= c.value
    case 'referrals_min':
      return s.referrals >= c.value
    case 'phone_verified':
      return s.phoneVerified
    case 'kyc_complete':
      return s.kycComplete
    case 'never_won':
      return s.wins === 0
  }
}

export function meetsRule(r: Pick<EntryRule, 'match' | 'conditions'>, s: PlayerStats): boolean {
  if (!r.conditions.length) return true
  return r.match === 'any' ? r.conditions.some((c) => meetsCondition(c, s)) : r.conditions.every((c) => meetsCondition(c, s))
}

/** One condition in words for players: "Take part in at least 3 raffle draws (you have 1)" */
export function conditionText(c: EntryCondition, s?: PlayerStats): string {
  const info = CONDITIONS[c.kind]
  const need = info.need(c.value)
  return s && info.have ? `${need} (${info.have(s)})` : need
}

/** One condition in words for admins: "Has entered at least 3 raffles" */
export function conditionLabel(c: EntryCondition): string {
  const info = CONDITIONS[c.kind]
  return info.numeric ? info.label.replace('N', c.value.toLocaleString('en-NG')) : info.label
}

/** A rule in a line for admins */
export function ruleSummary(r: Pick<EntryRule, 'match' | 'conditions'>): string {
  return r.conditions.map(conditionLabel).join(r.match === 'any' ? ' OR ' : ' AND ')
}

/** The rules a player does not meet; empty = they may enter */
export function unmetRules(rules: EntryRule[], s: PlayerStats): EntryRule[] {
  return rules.filter((r) => !meetsRule(r, s))
}

/** What a player is told when rules keep them out: each unmet condition with where they stand */
export function unmetText(rules: EntryRule[], s: PlayerStats, lead = 'To enter this raffle'): string {
  const parts = unmetRules(rules, s).map((r) => {
    const missing = r.match === 'any' ? r.conditions : r.conditions.filter((c) => !meetsCondition(c, s))
    const words = missing.map((c) => conditionText(c, s))
    return r.match === 'any' && words.length > 1 ? `one of: ${words.join('; or ')}` : words.join('; ')
  })
  return parts.length ? `${lead}: ${parts.join('. ')}.` : ''
}
