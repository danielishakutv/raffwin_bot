/**
 * The Books (spec 4.3 and 8.4.7): money received or spent OUTSIDE Raffle Win,
 * in bank accounts, cash boxes, wallets and the processor balance. Nothing
 * here touches the ledger or the Finance report.
 *
 * Rules kept here:
 *  - amounts are bigint kobo; every sum is read as text and mapped with
 *    Number (exact up to 9e15 kobo), never cast to int, so totals above
 *    ₦21M are right;
 *  - an entry is never edited or deleted: it is voided with a reason and
 *    entered again (the database trigger allows only that one update);
 *  - a transfer is two entries sharing transfer_group_id, written only by
 *    createTransfer and voided together;
 *  - every write is idempotent on (created_by_admin_id, idempotency_key): a
 *    second press of Save returns the first result;
 *  - occurred_on may not be after today in Lagos;
 *  - the opening balance is fixed once the account has its first entry;
 *  - summaries leave transfers out and show sales_settlement on its own line.
 * Writes are audited inside their transaction.
 */
import { createHash, randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  BOOK_CATEGORY_LABELS,
  type BookAccount,
  type BookAccountBody,
  type BookCategory,
  type BookEntry,
  type BookEntryBody,
  type BooksSummary,
  type BookTransferBody,
} from '@raffwin/shared/admin-web'
import type { Page } from '@raffwin/shared'
import type { AppContext, RequestMeta } from '../context'
import { uniqueViolation } from '../db/client'
import { adminUsers, bookAccounts, bookEntries, raffles, type BookAccountRow, type BookEntryRow } from '../db/schema'
import { HttpError } from '../lib/http-error'
import { LOCK_KEYS } from '../lib/locks'
import type { Tx } from '../services/ledger'
import { appendAudit } from './audit'

/* CSV ------------------------------------------------------------------------------------ */

/**
 * One CSV cell. Quoted when it holds a comma, quote or line break, and a text
 * that a spreadsheet would run as a formula (starting = + - @ or a control
 * character) gets a leading apostrophe. A plain number, or a phone in the
 * +234 form, is left as it is.
 */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return String(value)
  let v = value
  if (/^[=+\-@\t\r]/.test(v) && !/^[+-]?\d+(\.\d+)?$/.test(v)) v = `'${v}`
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
}

/** Rows as a CSV file: a byte order mark (so spreadsheets read UTF-8, ₦ included) and CRLF line ends */
export function toCsv(rows: readonly (readonly (string | number | null | undefined)[])[]): string {
  return `﻿${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`
}

/** 12345 kobo -> "123.45" (amounts in the Books are always positive) */
function naira(kobo: number): string {
  const sign = kobo < 0 ? '-' : ''
  const k = Math.abs(kobo)
  return `${sign}${Math.trunc(k / 100)}.${String(k % 100).padStart(2, '0')}`
}

/* Days ------------------------------------------------------------------------------------ */

/** YYYY-MM-DD of the Lagos calendar day (UTC+1, no daylight saving) containing `ms` */
export function lagosDay(ms: number): string {
  return new Date(ms + 3_600_000).toISOString().slice(0, 10)
}

/** A real calendar day, not after today in Lagos */
function checkDay(ctx: Pick<AppContext, 'now'>, day: string, field: string): void {
  const parsed = new Date(`${day}T00:00:00Z`)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new HttpError('INVALID_INPUT', 'That is not a real date.', { [field]: 'Not a date' })
  }
  if (day > lagosDay(ctx.now())) throw new HttpError('INVALID_INPUT', 'That date is in the future. Enter the day the money moved.', { [field]: 'In the future' })
}

function checkPeriod(q: { from?: string; to?: string }): void {
  for (const [field, day] of [['from', q.from], ['to', q.to]] as const) {
    if (day && Number.isNaN(new Date(`${day}T00:00:00Z`).getTime())) throw new HttpError('INVALID_INPUT', 'That is not a real date.', { [field]: 'Not a date' })
  }
  if (q.from && q.to && q.from > q.to) throw new HttpError('INVALID_INPUT', 'The start of the period is after its end.', { from: 'After the end' })
}

/* Accounts -------------------------------------------------------------------------------- */

/** bigint sums as text, so nothing is cast to a 32-bit int on the way */
const sumIn = sql<string>`coalesce(sum(${bookEntries.amountKobo}) filter (where ${bookEntries.direction} = 'in' and ${bookEntries.voidedAt} is null), 0)::text`
const sumOut = sql<string>`coalesce(sum(${bookEntries.amountKobo}) filter (where ${bookEntries.direction} = 'out' and ${bookEntries.voidedAt} is null), 0)::text`

function toAccount(a: BookAccountRow, inKobo: number, outKobo: number, entries: number): BookAccount {
  return {
    id: a.id,
    name: a.name,
    kind: a.kind,
    currency: 'NGN',
    openingBalanceKobo: Number(a.openingBalanceKobo),
    inKobo,
    outKobo,
    balanceKobo: Number(a.openingBalanceKobo) + inKobo - outKobo,
    entries,
    note: a.note,
    archivedAt: a.archivedAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
  }
}

async function accountsWhere(ctx: Pick<AppContext, 'db'>, where: SQL | undefined): Promise<BookAccount[]> {
  const rows = await ctx.db
    .select({ a: bookAccounts, inKobo: sumIn, outKobo: sumOut, entries: sql<number>`count(${bookEntries.id})::int` })
    .from(bookAccounts)
    .leftJoin(bookEntries, eq(bookEntries.accountId, bookAccounts.id))
    .where(where)
    .groupBy(bookAccounts.id)
    .orderBy(sql`${bookAccounts.archivedAt} is not null`, asc(bookAccounts.createdAt))
  return rows.map((r) => toAccount(r.a, Number(r.inKobo), Number(r.outKobo), r.entries))
}

/** GET /books/accounts: every account with its running balance, archived ones last */
export function listAccounts(ctx: Pick<AppContext, 'db'>): Promise<BookAccount[]> {
  return accountsWhere(ctx, undefined)
}

async function getAccount(ctx: Pick<AppContext, 'db'>, id: string): Promise<BookAccount> {
  const [account] = await accountsWhere(ctx, eq(bookAccounts.id, id))
  if (!account) throw new HttpError('NOT_FOUND', 'No such account.')
  return account
}

function accountNameTaken(error: unknown): never {
  if (uniqueViolation(error) === 'book_accounts_name_key') {
    throw new HttpError('INVALID_INPUT', 'There is already an account with that name.', { name: 'Taken' })
  }
  throw error
}

const accountSnapshot = (a: BookAccountRow) => ({ name: a.name, kind: a.kind, openingBalanceKobo: Number(a.openingBalanceKobo), note: a.note, archivedAt: a.archivedAt?.toISOString() ?? null })

export async function createAccount(ctx: AppContext, adminId: string, body: BookAccountBody, meta: RequestMeta): Promise<BookAccount> {
  let id = ''
  try {
    await ctx.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(bookAccounts)
        .values({ name: body.name, kind: body.kind, openingBalanceKobo: body.openingBalanceKobo, note: body.note, createdByAdminId: adminId, updatedByAdminId: adminId })
        .returning()
      if (!row) throw new Error('book account insert returned no row')
      id = row.id
      await appendAudit(tx, { adminId, action: 'books.account.create', targetType: 'book_account', targetId: row.id, after: accountSnapshot(row), ipHash: meta.ipHash })
    })
  } catch (error) {
    accountNameTaken(error)
  }
  return getAccount(ctx, id)
}

/** PUT /books/accounts/:id: the opening balance only while the account has no entries */
export async function updateAccount(ctx: AppContext, adminId: string, id: string, body: BookAccountBody, meta: RequestMeta): Promise<BookAccount> {
  try {
    await ctx.db.transaction(async (tx) => {
      // Entries lock the account row too, so none can land between this count and the update
      const [row] = await tx.select().from(bookAccounts).where(eq(bookAccounts.id, id)).for('update')
      if (!row) throw new HttpError('NOT_FOUND', 'No such account.')
      if (row.archivedAt) throw new HttpError('INVALID_INPUT', 'This account is archived and cannot be changed.')
      if (body.openingBalanceKobo !== Number(row.openingBalanceKobo)) {
        const [used] = await tx.select({ n: sql<number>`count(*)::int` }).from(bookEntries).where(eq(bookEntries.accountId, id))
        if ((used?.n ?? 0) > 0) {
          throw new HttpError('INVALID_INPUT', 'The opening balance is fixed once the account has entries. Record the difference as an entry instead.', {
            openingBalanceKobo: 'Fixed',
          })
        }
      }
      const [updated] = await tx
        .update(bookAccounts)
        .set({ name: body.name, kind: body.kind, openingBalanceKobo: body.openingBalanceKobo, note: body.note, updatedByAdminId: adminId, updatedAt: sql`now()` })
        .where(eq(bookAccounts.id, id))
        .returning()
      if (!updated) throw new HttpError('NOT_FOUND', 'No such account.')
      await appendAudit(tx, { adminId, action: 'books.account.update', targetType: 'book_account', targetId: id, before: accountSnapshot(row), after: accountSnapshot(updated), ipHash: meta.ipHash })
    })
  } catch (error) {
    accountNameTaken(error)
  }
  return getAccount(ctx, id)
}

/** Archived accounts keep their entries and take no new ones; a void still works */
export async function archiveAccount(ctx: AppContext, adminId: string, id: string, meta: RequestMeta): Promise<BookAccount> {
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(bookAccounts).where(eq(bookAccounts.id, id)).for('update')
    if (!row) throw new HttpError('NOT_FOUND', 'No such account.')
    if (row.archivedAt) throw new HttpError('INVALID_INPUT', 'This account is already archived.')
    const [updated] = await tx
      .update(bookAccounts)
      .set({ archivedAt: new Date(ctx.now()), updatedByAdminId: adminId, updatedAt: sql`now()` })
      .where(eq(bookAccounts.id, id))
      .returning()
    if (!updated) throw new HttpError('NOT_FOUND', 'No such account.')
    await appendAudit(tx, { adminId, action: 'books.account.archive', targetType: 'book_account', targetId: id, before: accountSnapshot(row), after: accountSnapshot(updated), ipHash: meta.ipHash })
  })
  return getAccount(ctx, id)
}

/* Entries --------------------------------------------------------------------------------- */

const creator = alias(adminUsers, 'book_creator')
const voider = alias(adminUsers, 'book_voider')

const entryColumns = {
  e: bookEntries,
  accountName: bookAccounts.name,
  raffleName: raffles.prizeName,
  createdBy: creator.name,
  voidedBy: voider.name,
}

function entryQuery(ctx: Pick<AppContext, 'db'>) {
  return ctx.db
    .select(entryColumns)
    .from(bookEntries)
    .innerJoin(bookAccounts, eq(bookAccounts.id, bookEntries.accountId))
    .innerJoin(creator, eq(creator.id, bookEntries.createdByAdminId))
    .leftJoin(voider, eq(voider.id, bookEntries.voidedByAdminId))
    // No foreign key: a raffle removed by a data reset simply has no name any more
    .leftJoin(raffles, eq(raffles.id, bookEntries.raffleId))
}

type EntryRow = { e: BookEntryRow; accountName: string; raffleName: string | null; createdBy: string; voidedBy: string | null }

function toEntry(r: EntryRow): BookEntry {
  const e = r.e
  return {
    id: e.id,
    accountId: e.accountId,
    accountName: r.accountName,
    direction: e.direction,
    amountKobo: Number(e.amountKobo),
    category: e.category as BookCategory,
    occurredOn: e.occurredOn,
    counterparty: e.counterparty,
    note: e.note,
    reference: e.reference,
    raffleId: e.raffleId,
    raffleName: r.raffleName,
    transferGroupId: e.transferGroupId,
    createdBy: r.createdBy,
    createdAt: e.createdAt.toISOString(),
    voidedAt: e.voidedAt?.toISOString() ?? null,
    voidedBy: r.voidedBy,
    voidReason: e.voidReason,
  }
}

async function entriesByIds(ctx: Pick<AppContext, 'db'>, ids: string[]): Promise<BookEntry[]> {
  if (ids.length === 0) return []
  const rows = await entryQuery(ctx).where(inArray(bookEntries.id, ids)).orderBy(asc(bookEntries.createdAt), asc(bookEntries.direction))
  return rows.map(toEntry)
}

/** A live account for a new entry, locked for the rest of the transaction */
async function liveAccount(tx: Tx, id: string, field: string): Promise<BookAccountRow> {
  const [row] = await tx.select().from(bookAccounts).where(eq(bookAccounts.id, id)).for('update')
  if (!row) throw new HttpError('INVALID_INPUT', 'There is no such account.', { [field]: 'Not found' })
  if (row.archivedAt) throw new HttpError('INVALID_INPUT', `"${row.name}" is archived and takes no new entries.`, { [field]: 'Archived' })
  return row
}

async function byKey(tx: Tx, adminId: string, key: string): Promise<BookEntryRow | null> {
  const [row] = await tx.select().from(bookEntries).where(and(eq(bookEntries.createdByAdminId, adminId), eq(bookEntries.idempotencyKey, key)))
  return row ?? null
}

const entrySnapshot = (e: BookEntryRow) => ({
  accountId: e.accountId,
  direction: e.direction,
  amountKobo: Number(e.amountKobo),
  category: e.category,
  occurredOn: e.occurredOn,
  counterparty: e.counterparty,
  note: e.note,
  reference: e.reference,
  raffleId: e.raffleId,
  transferGroupId: e.transferGroupId,
})

/**
 * POST /books/entries. Never a transfer (the body schema refuses the
 * category). A replay of the same key returns the first entry with
 * created false; the same key with a different entry is refused.
 */
export async function createEntry(ctx: AppContext, adminId: string, body: BookEntryBody, meta: RequestMeta): Promise<{ entry: BookEntry; created: boolean }> {
  if ((body.category as string) === 'transfer') {
    throw new HttpError('INVALID_INPUT', 'A transfer between accounts is made with Transfer, which writes both sides.', { category: 'Use Transfer' })
  }
  checkDay(ctx, body.occurredOn, 'occurredOn')
  if (body.raffleId) {
    const [raffle] = await ctx.db.select({ id: raffles.id }).from(raffles).where(eq(raffles.id, body.raffleId))
    if (!raffle) throw new HttpError('INVALID_INPUT', 'There is no such raffle.', { raffleId: 'Not found' })
  }
  const result = await ctx.db.transaction(async (tx) => {
    const earlier = await byKey(tx, adminId, body.idempotencyKey)
    if (earlier) return { id: sameEntry(earlier, body), created: false }
    await liveAccount(tx, body.accountId, 'accountId')
    const [row] = await tx
      .insert(bookEntries)
      .values({
        accountId: body.accountId,
        direction: body.direction,
        amountKobo: body.amountKobo,
        category: body.category,
        occurredOn: body.occurredOn,
        counterparty: body.counterparty || null,
        note: body.note,
        reference: body.reference || null,
        raffleId: body.raffleId ?? null,
        idempotencyKey: body.idempotencyKey,
        createdByAdminId: adminId,
      })
      .onConflictDoNothing({ target: [bookEntries.createdByAdminId, bookEntries.idempotencyKey] })
      .returning()
    if (!row) {
      // A concurrent press of the same Save committed first
      const first = await byKey(tx, adminId, body.idempotencyKey)
      if (!first) throw new Error('book entry insert conflicted but no entry holds the key')
      return { id: sameEntry(first, body), created: false }
    }
    await appendAudit(tx, { adminId, action: 'books.entry.create', targetType: 'book_entry', targetId: row.id, after: entrySnapshot(row), ipHash: meta.ipHash })
    return { id: row.id, created: true }
  })
  const [entry] = await entriesByIds(ctx, [result.id])
  if (!entry) throw new Error('book entry vanished after it was written')
  return { entry, created: result.created }
}

/** The entry an idempotency key already holds, when it is the one being entered again */
function sameEntry(earlier: BookEntryRow, body: BookEntryBody): string {
  if (earlier.accountId !== body.accountId || earlier.direction !== body.direction || Number(earlier.amountKobo) !== body.amountKobo || earlier.transferGroupId !== null) {
    throw new HttpError('INVALID_INPUT', 'This Save was already used for a different entry. Reload the page and enter it again.')
  }
  return earlier.id
}

/**
 * The second leg's idempotency key, derived from the first so a replay finds
 * both: sha256 of the key, shaped as a version 4 uuid.
 */
export function derivedUuid(key: string): string {
  const h = createHash('sha256').update(`book-transfer-in:${key}`).digest('hex')
  const variant = ((parseInt(h[16] ?? '0', 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** POST /books/transfers: out of one live account and into another, in one transaction */
export async function createTransfer(ctx: AppContext, adminId: string, body: BookTransferBody, meta: RequestMeta): Promise<{ entries: BookEntry[]; created: boolean }> {
  if (body.fromAccountId === body.toAccountId) throw new HttpError('INVALID_INPUT', 'Choose two different accounts.', { toAccountId: 'Same account' })
  checkDay(ctx, body.occurredOn, 'occurredOn')
  const result = await ctx.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEYS.bookTransfer})`)
    const earlier = await byKey(tx, adminId, body.idempotencyKey)
    if (earlier) {
      if (!earlier.transferGroupId || earlier.accountId !== body.fromAccountId || Number(earlier.amountKobo) !== body.amountKobo) {
        throw new HttpError('INVALID_INPUT', 'This Save was already used for a different entry. Reload the page and enter it again.')
      }
      const legs = await tx.select({ id: bookEntries.id }).from(bookEntries).where(eq(bookEntries.transferGroupId, earlier.transferGroupId))
      return { ids: legs.map((l) => l.id), created: false }
    }
    // Locked in a fixed order, so two transfers between the same pair cannot deadlock
    const [first, second] = [body.fromAccountId, body.toAccountId].sort()
    const a = await liveAccount(tx, first as string, first === body.fromAccountId ? 'fromAccountId' : 'toAccountId')
    const b = await liveAccount(tx, second as string, second === body.fromAccountId ? 'fromAccountId' : 'toAccountId')
    const from = a.id === body.fromAccountId ? a : b
    const to = a.id === body.toAccountId ? a : b
    const group = randomUUID()
    const common = { amountKobo: body.amountKobo, category: 'transfer', occurredOn: body.occurredOn, note: body.note, transferGroupId: group, createdByAdminId: adminId }
    const legs = await tx
      .insert(bookEntries)
      .values([
        { ...common, accountId: from.id, direction: 'out' as const, counterparty: to.name, idempotencyKey: body.idempotencyKey },
        { ...common, accountId: to.id, direction: 'in' as const, counterparty: from.name, idempotencyKey: derivedUuid(body.idempotencyKey) },
      ])
      .returning()
    await appendAudit(tx, {
      adminId,
      action: 'books.transfer.create',
      targetType: 'book_transfer',
      targetId: group,
      after: { from: from.id, to: to.id, amountKobo: body.amountKobo, occurredOn: body.occurredOn, note: body.note, entryIds: legs.map((l) => l.id) },
      ipHash: meta.ipHash,
    })
    return { ids: legs.map((l) => l.id), created: true }
  })
  return { entries: await entriesByIds(ctx, result.ids), created: result.created }
}

/** POST /books/entries/:id/void: a transfer leg voids its pair in the same statement */
export async function voidEntry(ctx: AppContext, adminId: string, id: string, reason: string, meta: RequestMeta): Promise<BookEntry[]> {
  const ids = await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(bookEntries).where(eq(bookEntries.id, id)).for('update')
    if (!row) throw new HttpError('NOT_FOUND', 'No such entry.')
    if (row.voidedAt) throw new HttpError('INVALID_INPUT', 'This entry is already voided.')
    if (row.transferGroupId) await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEYS.bookTransfer})`)
    const at = new Date(ctx.now())
    const voided = await tx
      .update(bookEntries)
      .set({ voidedAt: at, voidedByAdminId: adminId, voidReason: reason })
      .where(and(row.transferGroupId ? eq(bookEntries.transferGroupId, row.transferGroupId) : eq(bookEntries.id, id), isNull(bookEntries.voidedAt)))
      .returning({ id: bookEntries.id })
    await appendAudit(tx, {
      adminId,
      action: 'books.entry.void',
      targetType: row.transferGroupId ? 'book_transfer' : 'book_entry',
      targetId: row.transferGroupId ?? id,
      before: entrySnapshot(row),
      after: { voided: voided.map((v) => v.id), reason },
      ipHash: meta.ipHash,
    })
    return voided.map((v) => v.id)
  })
  return entriesByIds(ctx, ids)
}

/** Cursor "<occurred_on>|<created_at iso ms>|<id>", newest first */
function parseCursor(cursor: string | undefined): { day: string; at: string; id: string } | null {
  if (!cursor) return null
  const [day, at, id] = cursor.split('|')
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !at || Number.isNaN(new Date(at).getTime()) || !id || !/^[0-9a-f-]{36}$/.test(id)) {
    throw new HttpError('INVALID_INPUT', 'Malformed cursor.')
  }
  return { day, at, id }
}

export interface EntriesFilter {
  account?: string
  from?: string
  to?: string
  direction?: 'in' | 'out'
  category?: BookCategory
  show?: 'all' | 'live'
}

function entriesWhere(q: EntriesFilter): SQL | undefined {
  return and(
    q.account ? eq(bookEntries.accountId, q.account) : undefined,
    q.from ? gte(bookEntries.occurredOn, q.from) : undefined,
    q.to ? lte(bookEntries.occurredOn, q.to) : undefined,
    q.direction ? eq(bookEntries.direction, q.direction) : undefined,
    q.category ? eq(bookEntries.category, q.category) : undefined,
    q.show === 'live' ? isNull(bookEntries.voidedAt) : undefined,
  )
}

/** GET /books/entries: newest day first, then newest entry */
export async function listEntries(ctx: Pick<AppContext, 'db'>, q: EntriesFilter & { cursor?: string; limit: number }): Promise<Page<BookEntry>> {
  checkPeriod(q)
  const before = parseCursor(q.cursor)
  const at = sql`date_trunc('milliseconds', ${bookEntries.createdAt})`
  const rows = await entryQuery(ctx)
    .where(
      and(
        entriesWhere(q),
        before ? sql`(${bookEntries.occurredOn}, ${at}, ${bookEntries.id}) < (${before.day}::date, ${before.at}::timestamptz, ${before.id}::uuid)` : undefined,
      ),
    )
    .orderBy(desc(bookEntries.occurredOn), desc(at), desc(bookEntries.id))
    .limit(q.limit + 1)
  const page = rows.slice(0, q.limit)
  const last = page[page.length - 1]
  return {
    items: page.map(toEntry),
    nextCursor: rows.length > q.limit && last ? `${last.e.occurredOn}|${last.e.createdAt.toISOString()}|${last.e.id}` : null,
  }
}

/* Summary and export ---------------------------------------------------------------------- */

/** GET /books/summary: transfers apart, voided entries nowhere, balances as at the end of the period */
export async function summary(ctx: Pick<AppContext, 'db'>, q: { from?: string; to?: string }): Promise<BooksSummary> {
  checkPeriod(q)
  const inPeriod = and(isNull(bookEntries.voidedAt), q.from ? gte(bookEntries.occurredOn, q.from) : undefined, q.to ? lte(bookEntries.occurredOn, q.to) : undefined)
  const notTransfer = sql`${bookEntries.category} <> 'transfer'`
  const categories = await ctx.db
    .select({ category: bookEntries.category, inKobo: sumIn, outKobo: sumOut })
    .from(bookEntries)
    .where(and(inPeriod, notTransfer))
    .groupBy(bookEntries.category)
  const [transfers] = await ctx.db
    .select({ kobo: sql<string>`coalesce(sum(${bookEntries.amountKobo}), 0)::text` })
    .from(bookEntries)
    .where(and(inPeriod, eq(bookEntries.category, 'transfer'), eq(bookEntries.direction, 'out')))
  // Per account: movement in the period (transfers included, they move that account's money) and the balance at its end
  const accountRows = await ctx.db
    .select({
      a: bookAccounts,
      inKobo: sql<string>`coalesce(sum(${bookEntries.amountKobo}) filter (where ${bookEntries.direction} = 'in' and ${q.from ? sql`${bookEntries.occurredOn} >= ${q.from}` : sql`true`}), 0)::text`,
      outKobo: sql<string>`coalesce(sum(${bookEntries.amountKobo}) filter (where ${bookEntries.direction} = 'out' and ${q.from ? sql`${bookEntries.occurredOn} >= ${q.from}` : sql`true`}), 0)::text`,
      netToEnd: sql<string>`coalesce(sum(case when ${bookEntries.direction} = 'in' then ${bookEntries.amountKobo} else -${bookEntries.amountKobo} end), 0)::text`,
    })
    .from(bookAccounts)
    .leftJoin(
      bookEntries,
      and(eq(bookEntries.accountId, bookAccounts.id), isNull(bookEntries.voidedAt), q.to ? lte(bookEntries.occurredOn, q.to) : undefined),
    )
    .groupBy(bookAccounts.id)
    .orderBy(sql`${bookAccounts.archivedAt} is not null`, asc(bookAccounts.createdAt))
  const byCategory = categories
    .map((c) => ({ category: c.category as BookCategory, inKobo: Number(c.inKobo), outKobo: Number(c.outKobo) }))
    .sort((x, y) => Object.keys(BOOK_CATEGORY_LABELS).indexOf(x.category) - Object.keys(BOOK_CATEGORY_LABELS).indexOf(y.category))
  const inKobo = byCategory.reduce((s, c) => s + c.inKobo, 0)
  const outKobo = byCategory.reduce((s, c) => s + c.outKobo, 0)
  return {
    period: { from: q.from ?? null, to: q.to ?? null },
    inKobo,
    outKobo,
    netKobo: inKobo - outKobo,
    salesSettlementKobo: byCategory.find((c) => c.category === 'sales_settlement')?.inKobo ?? 0,
    transfersKobo: Number(transfers?.kobo ?? 0),
    byCategory,
    byAccount: accountRows
      // An archived account with nothing in the period is not part of it
      .filter((r) => !r.a.archivedAt || Number(r.inKobo) > 0 || Number(r.outKobo) > 0)
      .map((r) => ({
        accountId: r.a.id,
        name: r.a.name,
        kind: r.a.kind,
        inKobo: Number(r.inKobo),
        outKobo: Number(r.outKobo),
        balanceKobo: Number(r.a.openingBalanceKobo) + Number(r.netToEnd),
      })),
  }
}

/** Most rows one export carries; a longer period is exported in parts */
export const BOOKS_EXPORT_MAX = 50_000

/** GET /books/export.csv: every entry in the period, voided ones marked, oldest first */
export async function exportCsv(ctx: Pick<AppContext, 'db'>, q: { from?: string; to?: string }): Promise<string> {
  checkPeriod(q)
  const rows = await entryQuery(ctx)
    .where(entriesWhere(q))
    .orderBy(asc(bookEntries.occurredOn), asc(bookEntries.createdAt), asc(bookEntries.id))
    .limit(BOOKS_EXPORT_MAX)
  const header = ['Date', 'Account', 'Direction', 'Amount (NGN)', 'Category', 'Counterparty', 'Note', 'Reference', 'Raffle', 'Transfer', 'Entered by', 'Entered at', 'Voided at', 'Voided by', 'Void reason']
  return toCsv([
    header,
    ...rows.map(toEntry).map((e) => [
      e.occurredOn,
      e.accountName,
      e.direction === 'in' ? 'In' : 'Out',
      naira(e.amountKobo),
      BOOK_CATEGORY_LABELS[e.category] ?? e.category,
      e.counterparty,
      e.note,
      e.reference,
      e.raffleName ?? e.raffleId,
      e.transferGroupId,
      e.createdBy,
      e.createdAt,
      e.voidedAt,
      e.voidedBy,
      e.voidReason,
    ]),
  ])
}
