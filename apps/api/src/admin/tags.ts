/**
 * Player tags, admin side (11 Dec): make and edit tags, put them on players
 * (one at a time or a pasted list), and count who a raffle audience reaches.
 * Every change is in the audit log. Tags are archived, never deleted.
 *
 * Built-in tags: "Player" (system 'default') is on every player and given at
 * sign-up; "No raffles" (system 'blocked') keeps its players out of every
 * raffle. Both can be renamed and recoloured, never archived, and never lose
 * what makes them special.
 */
import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { normalizeNigerianPhone } from '@raffwin/shared'
import type { TagBody } from '@raffwin/shared/admin-schemas'
import type { AdminTag } from '@raffwin/shared/admin-types'
import type { AppContext } from '../context'
import { uniqueViolation } from '../db/client'
import { playerTags, users, userTags, type AdminUserRow, type PlayerTagRow } from '../db/schema'
import { HttpError } from '../lib/http-error'
import { mayEnterSql } from '../services/tags'
import { appendAudit } from './audit'
import { can, type PermissionCaller } from './permissions'

/** The admin making a tag change: their role's permissions decide blocking tags; their own player account is off limits */
export type TagActor = Pick<AdminUserRow, 'id' | 'telegramId'> & PermissionCaller

/**
 * Tagging rules on top of 'users.tag': only admins who may suspend players
 * add or remove a tag that keeps players out of raffles (it is a block by
 * another name), and nobody changes the tags on their own player account.
 */
function checkTagChange(actor: TagActor, changing: { name: string; blocksEntries: boolean }[], targetTelegramIds: (number | null)[]): void {
  const blocking = changing.find((t) => t.blocksEntries)
  if (blocking && !can(actor, 'users.suspend')) throw new HttpError('FORBIDDEN', `Only admins who can suspend players may add or remove "${blocking.name}".`)
  if (actor.telegramId !== null && targetTelegramIds.includes(actor.telegramId)) throw new HttpError('FORBIDDEN', 'You cannot change the tags on your own player account. Ask another admin.')
}

type Lookup = { kind: 'username'; value: string } | { kind: 'phone'; value: string } | { kind: 'telegram'; value: number } | { kind: 'invalid' }

/**
 * What one pasted line names, decided by its shape so it is looked up in one
 * column only: "@name" or any text is a username; "0803...", "+234..." or
 * "234..." (13 digits) is a phone; other digits are a Telegram id. A username
 * made only of digits needs its @.
 */
export function identify(line: string): Lookup {
  const t = line.trim()
  if (t.startsWith('@')) {
    const name = t.slice(1).toLowerCase()
    return /^[a-z0-9_]{3,32}$/.test(name) ? { kind: 'username', value: name } : { kind: 'invalid' }
  }
  if (/^\+?[\d\s-]+$/.test(t)) {
    const digits = t.replace(/\D/g, '')
    if (t.startsWith('+') || digits.startsWith('0') || (digits.length === 13 && digits.startsWith('234'))) {
      const phone = normalizeNigerianPhone(t)
      return phone ? { kind: 'phone', value: phone } : { kind: 'invalid' }
    }
    return /^\d{5,15}$/.test(digits) ? { kind: 'telegram', value: Number(digits) } : { kind: 'invalid' }
  }
  const name = t.toLowerCase()
  return /^[a-z0-9_]{3,32}$/.test(name) ? { kind: 'username', value: name } : { kind: 'invalid' }
}

function toAdminTag(t: PlayerTagRow, players: number): AdminTag {
  return {
    id: t.id,
    name: t.name,
    color: t.color,
    description: t.description,
    public: t.public,
    isDefault: t.isDefault,
    blocksEntries: t.blocksEntries,
    system: t.system ?? null,
    players,
    archivedAt: t.archivedAt?.toISOString() ?? null,
  }
}

export async function listTags(ctx: AppContext): Promise<AdminTag[]> {
  const rows = await ctx.db
    .select({ t: playerTags, n: sql<number>`(select count(*)::int from ${userTags} ut where ut.tag_id = ${playerTags.id})` })
    .from(playerTags)
    .orderBy(sql`${playerTags.archivedAt} is not null`, sql`${playerTags.system} is null`, asc(playerTags.name))
  return rows.map((r) => toAdminTag(r.t, r.n))
}

async function getTag(ctx: AppContext, id: string): Promise<AdminTag> {
  const tag = (await listTags(ctx)).find((t) => t.id === id)
  if (!tag) throw new HttpError('NOT_FOUND', 'No such tag.')
  return tag
}

function nameTaken(error: unknown): never {
  if (uniqueViolation(error) === 'player_tags_name_key') throw new HttpError('INVALID_INPUT', 'A tag with that name already exists.', { name: 'Already used' })
  throw error
}

export async function createTag(ctx: AppContext, adminId: string, body: TagBody): Promise<AdminTag> {
  const id = await ctx.db
    .transaction(async (tx) => {
      const [row] = await tx
        .insert(playerTags)
        .values({
          name: body.name,
          color: body.color,
          description: body.description,
          public: body.public,
          isDefault: body.isDefault,
          blocksEntries: body.blocksEntries,
          createdByAdminId: adminId,
          archivedAt: body.archived ? new Date(ctx.now()) : null,
        })
        .returning()
      if (!row) throw new Error('tag insert returned no row')
      await appendAudit(tx, { adminId, action: 'tag.create', targetType: 'player_tag', targetId: row.id, after: body })
      return row.id
    })
    .catch(nameTaken)
  return getTag(ctx, id)
}

export async function updateTag(ctx: AppContext, adminId: string, id: string, body: TagBody): Promise<AdminTag> {
  await ctx.db
    .transaction(async (tx) => {
      const [row] = await tx.select().from(playerTags).where(eq(playerTags.id, id)).for('update')
      if (!row) throw new HttpError('NOT_FOUND', 'No such tag.')
      if (row.system && body.archived) throw new HttpError('INVALID_INPUT', `"${row.name}" is built in and cannot be archived.`)
      if (row.system === 'default' && !body.isDefault) throw new HttpError('INVALID_INPUT', `"${row.name}" is the tag every new player gets; it stays that way.`)
      if (row.system === 'blocked' && !body.blocksEntries) throw new HttpError('INVALID_INPUT', `"${row.name}" is the built-in block; it always keeps its players out of raffles.`)
      await tx
        .update(playerTags)
        .set({
          name: body.name,
          color: body.color,
          description: body.description,
          public: body.public,
          isDefault: body.isDefault,
          blocksEntries: body.blocksEntries,
          archivedAt: body.archived ? (row.archivedAt ?? new Date(ctx.now())) : null,
          updatedAt: sql`now()`,
        })
        .where(eq(playerTags.id, id))
      await appendAudit(tx, {
        adminId,
        action: 'tag.update',
        targetType: 'player_tag',
        targetId: id,
        before: { name: row.name, color: row.color, description: row.description, public: row.public, isDefault: row.isDefault, blocksEntries: row.blocksEntries, archived: !!row.archivedAt },
        after: body,
      })
    })
    .catch(nameTaken)
  return getTag(ctx, id)
}

/** Replaces a player's tags; the change and the reason go in the audit log. */
export async function setUserTags(ctx: AppContext, actor: TagActor, userId: string, tagIds: string[], reason: string): Promise<string[]> {
  const adminId = actor.id
  const wanted = [...new Set(tagIds)]
  return ctx.db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id, telegramId: users.telegramId }).from(users).where(eq(users.id, userId)).for('update')
    if (!user) throw new HttpError('NOT_FOUND', 'No such player.')
    const known = wanted.length ? await tx.select({ id: playerTags.id, name: playerTags.name, archivedAt: playerTags.archivedAt }).from(playerTags).where(inArray(playerTags.id, wanted)) : []
    if (known.length !== wanted.length) throw new HttpError('INVALID_INPUT', 'One of those tags no longer exists. Reload and try again.')
    const before = (await tx.select({ id: userTags.tagId }).from(userTags).where(eq(userTags.userId, userId))).map((r) => r.id)
    const adding = wanted.filter((id) => !before.includes(id))
    const removing = before.filter((id) => !wanted.includes(id))
    const changing = adding.length || removing.length ? await tx.select({ name: playerTags.name, blocksEntries: playerTags.blocksEntries }).from(playerTags).where(inArray(playerTags.id, [...adding, ...removing])) : []
    if (changing.length) checkTagChange(actor, changing, [user.telegramId])
    const archivedAdd = known.find((t) => adding.includes(t.id) && t.archivedAt)
    if (archivedAdd) throw new HttpError('INVALID_INPUT', `"${archivedAdd.name}" is archived. Restore it before giving it to players.`)
    if (removing.length) await tx.delete(userTags).where(and(eq(userTags.userId, userId), inArray(userTags.tagId, removing)))
    if (adding.length) await tx.insert(userTags).values(adding.map((tagId) => ({ userId, tagId, addedByAdminId: adminId }))).onConflictDoNothing()
    if (adding.length || removing.length) {
      await appendAudit(tx, { adminId, action: 'user.tags', targetType: 'user', targetId: userId, before: { tagIds: before }, after: { tagIds: wanted, added: adding, removed: removing, reason } })
    }
    return wanted
  })
}

/**
 * Adds a tag to, or takes it from, many players: each line a username, a
 * Nigerian phone number or a Telegram id (see identify). Lines that match
 * nobody, or more than one player, are returned, so the admin sees exactly
 * what did not land.
 */
export async function tagMembers(
  ctx: AppContext,
  actor: TagActor,
  tagId: string,
  action: 'add' | 'remove',
  players: string[],
  reason: string,
): Promise<{ changed: number; matched: number; notFound: string[]; ambiguous: string[] }> {
  const [tag] = await ctx.db.select().from(playerTags).where(eq(playerTags.id, tagId))
  if (!tag) throw new HttpError('NOT_FOUND', 'No such tag.')
  if (action === 'add' && tag.archivedAt) throw new HttpError('INVALID_INPUT', `"${tag.name}" is archived. Restore it first.`)
  const lines = [...new Set(players.map((p) => p.trim()).filter(Boolean))]
  const found = new Map<string, { id: string; telegramId: number | null }>()
  const ambiguous: string[] = []
  for (const line of lines) {
    const who = identify(line)
    if (who.kind === 'invalid') continue
    const match =
      who.kind === 'phone'
        ? eq(users.phone, who.value)
        : who.kind === 'telegram'
          ? eq(users.telegramId, who.value)
          : sql`(lower(${users.username}) = ${who.value} or lower(${users.tgUsername}) = ${who.value})`
    const rows = await ctx.db.select({ id: users.id, telegramId: users.telegramId }).from(users).where(and(isNotNull(users.signedUpAt), match)).limit(2)
    if (rows.length > 1) ambiguous.push(line)
    else if (rows[0]) found.set(line, rows[0])
  }
  const targets = [...new Map([...found.values()].map((u) => [u.id, u])).values()]
  if (targets.length) checkTagChange(actor, [tag], targets.map((u) => u.telegramId))
  const ids = targets.map((u) => u.id)
  const changed = await ctx.db.transaction(async (tx) => {
    let n = 0
    if (ids.length && action === 'add') {
      n = (await tx.insert(userTags).values(ids.map((userId) => ({ userId, tagId, addedByAdminId: actor.id }))).onConflictDoNothing().returning({ u: userTags.userId })).length
    } else if (ids.length) {
      n = (await tx.delete(userTags).where(and(eq(userTags.tagId, tagId), inArray(userTags.userId, ids))).returning({ u: userTags.userId })).length
    }
    if (n) await appendAudit(tx, { adminId: actor.id, action: action === 'add' ? 'tag.members_add' : 'tag.members_remove', targetType: 'player_tag', targetId: tagId, after: { tag: tag.name, userIds: ids, changed: n, reason } })
    return n
  })
  return { changed, matched: ids.length, notFound: lines.filter((l) => !found.has(l) && !ambiguous.includes(l)), ambiguous }
}

/** How many signed-up, active players a raffle audience (tags and entry rules) lets in right now */
export async function audienceCount(ctx: AppContext, include: string[], exclude: string[], rules: string[] = []): Promise<{ players: number; total: number }> {
  const audience = sql`${JSON.stringify({ include, exclude, rules })}::jsonb`
  const [row] = await ctx.db
    .select({
      players: sql<number>`count(*) filter (where ${mayEnterSql(sql`${users.id}`, audience)})::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(users)
    .where(and(isNotNull(users.signedUpAt), eq(users.status, 'active')))
  return { players: row?.players ?? 0, total: row?.total ?? 0 }
}
