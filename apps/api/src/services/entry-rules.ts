/**
 * Entry rules on the server (owner, 11 Dec; @raffwin/shared entry-rules.ts
 * holds the conditions and their words). One set of SQL measurements is used
 * three ways, so they can never disagree:
 *
 *   playerStats    one player's numbers, for the entry check and the profile
 *   rulesOkSql     a whole rule set judged in SQL, for raffle alerts and the
 *                  editor's "how many players can enter" count
 *
 * Raffle counts leave out the raffle being entered (`raffleId`), so a player
 * who qualified for their first ticket qualifies for their second.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import type { EntryRule, PlayerStats, RulePurpose } from '@raffwin/shared'
import type { Db } from '../db/client'
import { entryRules } from '../db/schema'

type Reader = Pick<Db, 'select' | 'execute'>

/** Each measurement as SQL for the player in `u`, leaving out raffle `r` (null = none) */
function measures(u: SQL, r: SQL | null): Record<keyof PlayerStats, SQL> {
  const notThis = r ? sql`and e.raffle_id::text is distinct from ${r}::text` : sql``
  return {
    raffles: sql`(select count(distinct e.raffle_id)::int from entries e where e.user_id = ${u} ${notThis})`,
    drawnRaffles: sql`(select count(distinct e.raffle_id)::int from entries e join raffles rr on rr.id = e.raffle_id where e.user_id = ${u} and rr.status = 'drawn' ${notThis})`,
    balance: sql`(select u2.balance_cache from users u2 where u2.id = ${u})`,
    bought: sql`(select coalesce(sum(l.raffs), 0)::int from ledger l where l.user_id = ${u} and l.type in ('purchase', 'voucher'))`,
    accountDays: sql`(select floor(extract(epoch from (now() - coalesce(u2.signed_up_at, u2.created_at))) / 86400)::int from users u2 where u2.id = ${u})`,
    referrals: sql`(select count(*)::int from users u3 where u3.referred_by_user_id = ${u} and u3.signed_up_at is not null)`,
    phoneVerified: sql`(select u2.phone is not null and u2.phone_verified_at is not null from users u2 where u2.id = ${u})`,
    kycComplete: sql`(select u2.kyc_completed_at is not null from users u2 where u2.id = ${u})`,
    wins: sql`(select count(*)::int from raffle_prizes p where p.winner_user_id = ${u})`,
  }
}

/** One player's numbers, leaving out `raffleId` from the raffle counts */
export async function playerStats(db: Reader, userId: string, raffleId: string | null = null): Promise<PlayerStats> {
  const m = measures(sql`${userId}::uuid`, raffleId ? sql`${raffleId}` : null)
  const cols = Object.entries(m).map(([k, v]) => sql`${v} as ${sql.identifier(k)}`)
  const res = await db.execute(sql`select ${sql.join(cols, sql`, `)}`)
  const row = (res.rows[0] ?? {}) as Record<string, unknown>
  const n = (k: keyof PlayerStats) => Number(row[k] ?? 0)
  return {
    raffles: n('raffles'),
    drawnRaffles: n('drawnRaffles'),
    balance: n('balance'),
    bought: n('bought'),
    accountDays: n('accountDays'),
    referrals: n('referrals'),
    phoneVerified: row.phoneVerified === true,
    kycComplete: row.kycComplete === true,
    wins: n('wins'),
  }
}

/** SQL: condition `c` (a jsonb element) holds for the player. Mirrors meetsCondition() */
function conditionSql(c: SQL, m: Record<keyof PlayerStats, SQL>): SQL {
  const v = sql`(${c}->>'value')::bigint`
  return sql`(case ${c}->>'kind'
    when 'drawn_raffles_min' then ${m.drawnRaffles} >= ${v}
    when 'raffles_min' then ${m.raffles} >= ${v}
    when 'raffles_max' then ${m.raffles} <= ${v}
    when 'balance_min' then ${m.balance} >= ${v}
    when 'bought_min' then ${m.bought} >= ${v}
    when 'account_days_min' then ${m.accountDays} >= ${v}
    when 'referrals_min' then ${m.referrals} >= ${v}
    when 'phone_verified' then ${m.phoneVerified}
    when 'kyc_complete' then ${m.kycComplete}
    when 'never_won' then ${m.wins} = 0
    else false end)`
}

/**
 * SQL: the player in `userId` meets every entry rule named in `audience`
 * (a jsonb expression with a 'rules' array), leaving out raffle `raffleId`
 * from the counts. Mirrors unmetRules() being empty.
 */
export function rulesOkSql(userId: SQL, audience: SQL, raffleId: SQL | null): SQL {
  const m = measures(userId, raffleId)
  const ok = conditionSql(sql`c.value`, m)
  return sql`not exists (
    select 1 from entry_rules er
    where er.id::text in (select jsonb_array_elements_text(coalesce(${audience}->'rules', '[]'::jsonb)))
      and not (case when er.match = 'any'
                 then exists (select 1 from jsonb_array_elements(er.conditions) c where ${ok})
                 else not exists (select 1 from jsonb_array_elements(er.conditions) c where not coalesce(${ok}, false)) end)
  )`
}

/** Rules by id, in the order given; unknown ids are left out */
export async function rulesByIds(db: Reader, ids: string[]): Promise<EntryRule[]> {
  if (!ids.length) return []
  const rows = await db.select().from(entryRules).where(inArray(entryRules.id, ids))
  const byId = new Map(rows.map((r) => [r.id, { id: r.id, name: r.name, match: r.match, conditions: r.conditions } satisfies EntryRule]))
  return ids.map((id) => byId.get(id)).filter((r): r is EntryRule => !!r)
}

/**
 * Rule ids that are not rules of this purpose: refused, so a typo cannot quietly open a raffle
 * to everyone, and an entry rule cannot be ticked as a winner rule or the other way round
 */
export async function unknownRules(db: Reader, ids: string[], purpose: RulePurpose): Promise<string[]> {
  const wanted = [...new Set(ids)]
  if (!wanted.length) return []
  const rows = await db
    .select({ id: entryRules.id })
    .from(entryRules)
    .where(and(inArray(entryRules.id, wanted), eq(entryRules.purpose, purpose)))
  const known = new Set(rows.map((r) => r.id))
  return wanted.filter((id) => !known.has(id))
}
