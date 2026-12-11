/**
 * Entry and winner rules, admin side (11 Dec): make, edit and archive the
 * reusable conditions raffles tick in "Who can enter" (purpose entry) and
 * "Who can win" (purpose win, checked at the draw). A rule's purpose is fixed
 * when it is made. Editing a rule changes it for
 * every raffle that uses it, from the next entry on (tickets already bought
 * stay valid); the list says how many open and draft raffles use each.
 * Archived, never deleted. Every change is in the audit log.
 */
import { asc, eq, sql } from 'drizzle-orm'
import type { EntryRuleBody } from '@raffwin/shared/admin-schemas'
import type { AdminEntryRule } from '@raffwin/shared/admin-types'
import type { AppContext } from '../context'
import { uniqueViolation } from '../db/client'
import { entryRules, raffles, type EntryRuleRow } from '../db/schema'
import { HttpError } from '../lib/http-error'
import { appendAudit } from './audit'

function toAdmin(r: EntryRuleRow, used: number): AdminEntryRule {
  return { id: r.id, name: r.name, description: r.description, match: r.match, purpose: r.purpose, conditions: r.conditions, raffles: used, archivedAt: r.archivedAt?.toISOString() ?? null }
}

/** A raffle's entry and winner rule ids, as one jsonb array */
const ruleIdsOf = sql`(coalesce(${raffles.audience}->'rules', '[]'::jsonb) || coalesce(${raffles.audience}->'winRules', '[]'::jsonb))`

/** Open and draft raffles naming each rule */
async function usage(ctx: AppContext): Promise<Map<string, number>> {
  const rows = await ctx.db
    .select({ id: sql<string>`x.id`, n: sql<number>`count(distinct "raffles"."id")::int` })
    .from(sql`${raffles}, jsonb_array_elements_text(${ruleIdsOf}) as x(id)`)
    .where(sql`${raffles.status} in ('open', 'draft') and ${raffles.deletedAt} is null`)
    .groupBy(sql`x.id`)
  return new Map(rows.map((r) => [r.id, r.n]))
}

export async function listRules(ctx: AppContext): Promise<AdminEntryRule[]> {
  const [rows, used] = await Promise.all([ctx.db.select().from(entryRules).orderBy(asc(entryRules.name)), usage(ctx)])
  return rows.map((r) => toAdmin(r, used.get(r.id) ?? 0))
}

async function getRule(ctx: AppContext, id: string): Promise<AdminEntryRule> {
  const found = (await listRules(ctx)).find((r) => r.id === id)
  if (!found) throw new HttpError('NOT_FOUND', 'No such entry rule.')
  return found
}

function nameTaken(error: unknown): never {
  if (uniqueViolation(error) === 'entry_rules_name_key') throw new HttpError('INVALID_INPUT', 'A rule with that name already exists.', { name: 'Already used' })
  throw error
}

export async function createRule(ctx: AppContext, adminId: string, body: EntryRuleBody): Promise<AdminEntryRule> {
  const id = await ctx.db
    .transaction(async (tx) => {
      const [row] = await tx
        .insert(entryRules)
        .values({ name: body.name, description: body.description, match: body.match, purpose: body.purpose, conditions: body.conditions, createdByAdminId: adminId, archivedAt: body.archived ? sql`now()` : null })
        .returning({ id: entryRules.id })
      if (!row) throw new Error('entry rule insert returned no row')
      await appendAudit(tx, { adminId, action: 'entry_rule.create', targetType: 'entry_rule', targetId: row.id, after: body })
      return row.id
    })
    .catch(nameTaken)
  return getRule(ctx, id)
}

export async function updateRule(ctx: AppContext, adminId: string, id: string, body: EntryRuleBody, superAdmin = false): Promise<AdminEntryRule> {
  await ctx.db
    .transaction(async (tx) => {
      const [row] = await tx.select().from(entryRules).where(eq(entryRules.id, id)).for('update')
      if (!row) throw new HttpError('NOT_FOUND', 'No such entry rule.')
      // Changing a raffle that is open for entries takes a super admin (operations.updateRaffle);
      // changing the conditions of a rule an open raffle uses changes that raffle just the same
      const changesWho = body.match !== row.match || JSON.stringify(body.conditions) !== JSON.stringify(row.conditions)
      if (changesWho && !superAdmin) {
        const [open] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(raffles)
          .where(sql`${raffles.status} = 'open' and ${raffles.deletedAt} is null and ${ruleIdsOf} ? ${id}`)
        if ((open?.n ?? 0) > 0) {
          throw new HttpError('FORBIDDEN', `This rule is used by ${open!.n === 1 ? 'a raffle' : `${open!.n} raffles`} open for entries. Only a super admin can change its conditions; you can still rename it or make a new rule.`)
        }
      }
      await tx
        .update(entryRules)
        .set({
          name: body.name,
          description: body.description,
          match: body.match,
          conditions: body.conditions,
          archivedAt: body.archived ? (row.archivedAt ?? sql`now()`) : null,
          updatedAt: sql`now()`,
        })
        .where(eq(entryRules.id, id))
      await appendAudit(tx, {
        adminId,
        action: 'entry_rule.update',
        targetType: 'entry_rule',
        targetId: id,
        before: { name: row.name, description: row.description, match: row.match, conditions: row.conditions, archived: !!row.archivedAt },
        after: { ...body, purpose: row.purpose },
      })
    })
    .catch(nameTaken)
  return getRule(ctx, id)
}
