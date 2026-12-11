/**
 * Player tags on the player side (11 Dec): what a player carries, whether a
 * tag keeps them out of every raffle, the default tag at sign-up, and raffle
 * audiences as players see them. Admin management is in admin/tags.ts.
 */
import { eq, inArray, sql, type SQL } from 'drizzle-orm'
import { audienceOf, type Audience, type PublicAudience } from '@raffwin/shared'
import type { Db } from '../db/client'
import { playerTags, userTags } from '../db/schema'
import { rulesByIds, rulesOkSql } from './entry-rules'

type Reader = Pick<Db, 'select' | 'execute'>
type Writer = Pick<Db, 'execute'>

export interface TagState {
  tagIds: string[]
  /** A live (not archived) tag that blocks entries */
  blocked: boolean
}

export async function tagStateOf(db: Reader, userId: string): Promise<TagState> {
  const rows = await db
    .select({ id: userTags.tagId, blocks: playerTags.blocksEntries, archivedAt: playerTags.archivedAt })
    .from(userTags)
    .innerJoin(playerTags, eq(playerTags.id, userTags.tagId))
    .where(eq(userTags.userId, userId))
  return { tagIds: rows.map((r) => r.id), blocked: rows.some((r) => r.blocks && !r.archivedAt) }
}

/** Every live default tag, for a new player. Safe to repeat. */
export async function giveDefaultTags(db: Writer, userId: string): Promise<void> {
  await db.execute(sql`
    insert into ${userTags} (user_id, tag_id)
    select ${userId}::uuid, t.id from ${playerTags} t where t.is_default and t.archived_at is null
    on conflict (user_id, tag_id) do nothing`)
}

/** Raffle audiences with public tag names filled in, for many raffles at once */
export async function publicAudiences(db: Reader, audiences: unknown[]): Promise<PublicAudience[]> {
  const parsed = audiences.map(audienceOf)
  const ids = [...new Set(parsed.flatMap((a) => a.include))]
  const names = new Map(
    ids.length
      ? (await db.select({ id: playerTags.id, name: playerTags.name, public: playerTags.public }).from(playerTags).where(inArray(playerTags.id, ids))).map((t) => [
          t.id,
          t.public ? t.name : null,
        ])
      : [],
  )
  const rules = new Map((await rulesByIds(db, [...new Set(parsed.flatMap((a) => [...a.rules, ...a.winRules]))])).map((r) => [r.id, r]))
  return parsed.map((a) => ({
    include: a.include.map((id) => ({ id, name: names.get(id) ?? null })),
    exclude: a.exclude,
    rules: a.rules.map((id) => rules.get(id)).filter((r) => r !== undefined),
    winRules: a.winRules.map((id) => rules.get(id)).filter((r) => r !== undefined),
  }))
}

/**
 * SQL: the user in `userId` may enter a raffle whose audience is `audience`
 * (a jsonb expression): its tags (canEnter() in @raffwin/shared) and its
 * entry rules, with raffle `raffleId` left out of the raffle counts.
 */
export function mayEnterSql(userId: SQL, audience: SQL, raffleId: SQL | null = null): SQL {
  return sql`(
    ${rulesOkSql(userId, audience, raffleId)} and
    not exists (select 1 from ${userTags} ut join ${playerTags} pt on pt.id = ut.tag_id
                where ut.user_id = ${userId} and pt.blocks_entries and pt.archived_at is null)
    and not exists (select 1 from ${userTags} ut where ut.user_id = ${userId}
                    and ut.tag_id::text in (select jsonb_array_elements_text(${audience}->'exclude')))
    and (jsonb_array_length(${audience}->'include') = 0
         or exists (select 1 from ${userTags} ut where ut.user_id = ${userId}
                    and ut.tag_id::text in (select jsonb_array_elements_text(${audience}->'include'))))
  )`
}

/** Unknown tag ids in an audience: refused, so a typo cannot quietly open a raffle to everyone */
export async function unknownTags(db: Reader, audience: Audience): Promise<string[]> {
  const ids = [...new Set([...audience.include, ...audience.exclude])]
  if (!ids.length) return []
  const found = new Set((await db.select({ id: playerTags.id }).from(playerTags).where(inArray(playerTags.id, ids))).map((t) => t.id))
  return ids.filter((id) => !found.has(id))
}
