/**
 * Admin alerts (spec 3.7 and 8.3.6): things an admin must look at, shown at
 * the top of the Overview until acknowledged with a note, and delivered to
 * every active admin whose role holds alerts.receive.
 *
 * Raising and delivering are two steps on purpose:
 *   raiseAdminAlert(tx, ...)   inside the caller's transaction (a payment flag
 *                              commits with its alert, or neither does); it
 *                              only writes the admin_alerts row
 *   queueAlertDeliveries(ctx)  after commit (a worker pass, or the caller right
 *                              after its transaction): one outbound_messages
 *                              row per recipient, never inside a money transaction
 * Each admin gets the alert by email when they have a verified email, else by
 * Telegram while this server has a bot and the admin is bound to an account.
 * The outbound sender (messaging package) sends the queued rows.
 */
import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm'
import type { AdminAlert, AlertsPage } from '@raffwin/shared/admin-web'
import { appendAudit } from '../admin/audit'
import type { AppContext, RequestMeta } from '../context'
import type { Db } from '../db/client'
import { adminAlerts, adminRoles, adminUsers, outboundMessages, type AdminAlertRow, type AlertSeverity } from '../db/schema'
import { HttpError } from '../lib/http-error'

type Writer = Pick<Db, 'insert' | 'select'>

export interface AlertInput {
  /** One of ADMIN_ALERT_KINDS (@raffwin/shared/admin-web) */
  kind: string
  severity: AlertSeverity
  /** One line, plain text */
  title: string
  /** Plain text, no secrets: it is emailed as written */
  body: string
  data?: Record<string, unknown>
  /** Raise once: a second raise with the same key returns the first alert, e.g. sms_daily_cap:<lagos day> */
  dedupeKey?: string
}

/**
 * Writes the alert, in the caller's transaction when given one. With a
 * dedupeKey already used, nothing is written and the existing alert's id is
 * returned with created false.
 */
export async function raiseAdminAlert(db: Writer, input: AlertInput): Promise<{ id: string; created: boolean }> {
  const [row] = await db
    .insert(adminAlerts)
    .values({
      kind: input.kind,
      severity: input.severity,
      title: input.title.slice(0, 200),
      body: input.body.slice(0, 2000),
      data: input.data ?? {},
      dedupeKey: input.dedupeKey ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: adminAlerts.id })
  if (row) return { id: row.id, created: true }
  if (!input.dedupeKey) throw new Error('admin alert insert returned no row')
  const [existing] = await db.select({ id: adminAlerts.id }).from(adminAlerts).where(eq(adminAlerts.dedupeKey, input.dedupeKey))
  if (!existing) throw new Error(`admin alert ${input.dedupeKey} neither inserted nor found`)
  return { id: existing.id, created: false }
}

/** Active admins whose live role holds alerts.receive */
async function recipients(db: Pick<Db, 'select'>) {
  return db
    .select({ id: adminUsers.id, name: adminUsers.name, email: adminUsers.email, emailVerifiedAt: adminUsers.emailVerifiedAt, telegramId: adminUsers.telegramId })
    .from(adminUsers)
    .innerJoin(adminRoles, eq(adminRoles.key, adminUsers.role))
    .where(and(eq(adminUsers.status, 'active'), isNull(adminRoles.archivedAt), sql`${adminRoles.permissions} ? 'alerts.receive'`))
}

function alertEmailBody(a: AdminAlertRow, adminName: string): string {
  return [`Hello ${adminName},`, '', a.title, '', a.body, '', 'Open the admin to see it and acknowledge it with a note.'].join('\n')
}

/**
 * Queues the deliveries of alerts not yet queued (oldest first, at most
 * `limit`), one outbound_messages row per recipient and channel, idempotent
 * on (channel, dedupe_key alert:<alertId>:<adminId>). Safe to run from several
 * processes: each alert row is claimed with SKIP LOCKED.
 */
export async function queueAlertDeliveries(ctx: Pick<AppContext, 'db' | 'channels' | 'now'>, limit = 50): Promise<{ alerts: number; messages: number }> {
  return ctx.db.transaction(async (tx) => {
    const due = await tx
      .select()
      .from(adminAlerts)
      .where(isNull(adminAlerts.deliveriesQueuedAt))
      .orderBy(adminAlerts.createdAt)
      .limit(limit)
      .for('update', { skipLocked: true })
    if (due.length === 0) return { alerts: 0, messages: 0 }
    const people = await recipients(tx)
    // Telegram only while this process has a bot (spec 8.3.6)
    const telegramOn = Boolean(ctx.channels.telegram)
    let messages = 0
    for (const a of due) {
      const rows: (typeof outboundMessages.$inferInsert)[] = []
      for (const p of people) {
        const base = { purpose: 'admin_alert', adminId: p.id, alertId: a.id, refType: 'admin_alert', refId: a.id, dedupeKey: `alert:${a.id}:${p.id}` }
        if (p.email && p.emailVerifiedAt) {
          rows.push({ ...base, channel: 'email', destination: p.email, toName: p.name, subject: `Raffle Win admin: ${a.title}`.slice(0, 200), body: alertEmailBody(a, p.name) })
        } else if (telegramOn && p.telegramId !== null) {
          rows.push({ ...base, channel: 'telegram', destination: String(p.telegramId), toName: p.name, body: `${a.title}\n\n${a.body}` })
        }
      }
      if (rows.length) {
        const inserted = await tx.insert(outboundMessages).values(rows).onConflictDoNothing().returning({ id: outboundMessages.id })
        messages += inserted.length
      }
      await tx.update(adminAlerts).set({ deliveriesQueuedAt: new Date(ctx.now()) }).where(eq(adminAlerts.id, a.id))
    }
    return { alerts: due.length, messages }
  })
}

/* The Overview list and acknowledging ------------------------------------------------- */

function toAdminAlert(a: AdminAlertRow, acknowledgedBy: string | null): AdminAlert {
  return {
    id: a.id,
    kind: a.kind,
    severity: a.severity,
    title: a.title,
    body: a.body,
    data: a.data,
    createdAt: a.createdAt.toISOString(),
    acknowledgedAt: a.acknowledgedAt?.toISOString() ?? null,
    acknowledgedBy,
    ackNote: a.ackNote,
  }
}

function decodeCursor(cursor: string | undefined): { at: Date; id: string } | null {
  if (!cursor) return null
  const [iso, id] = cursor.split('|')
  const at = new Date(iso ?? '')
  if (Number.isNaN(at.getTime()) || !id || !/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError('INVALID_INPUT', 'Malformed cursor.')
  return { at, id }
}

/** GET /admin/v1/alerts: open ones (default) or all, newest first, with the open count */
export async function listAlerts(ctx: Pick<AppContext, 'db'>, q: { state: 'open' | 'all'; cursor?: string; limit: number }): Promise<AlertsPage> {
  const before = decodeCursor(q.cursor)
  const rows = await ctx.db
    .select({ a: adminAlerts, by: adminUsers.name })
    .from(adminAlerts)
    .leftJoin(adminUsers, eq(adminUsers.id, adminAlerts.acknowledgedByAdminId))
    .where(
      and(
        q.state === 'open' ? isNull(adminAlerts.acknowledgedAt) : undefined,
        before ? or(lt(adminAlerts.createdAt, before.at), and(eq(adminAlerts.createdAt, before.at), lt(adminAlerts.id, before.id))) : undefined,
      ),
    )
    .orderBy(desc(adminAlerts.createdAt), desc(adminAlerts.id))
    .limit(q.limit + 1)
  const page = rows.slice(0, q.limit)
  const last = page[page.length - 1]
  const [open] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(adminAlerts).where(isNull(adminAlerts.acknowledgedAt))
  return {
    items: page.map((r) => toAdminAlert(r.a, r.by)),
    nextCursor: rows.length > q.limit && last ? `${last.a.createdAt.toISOString()}|${last.a.id}` : null,
    open: open?.n ?? 0,
  }
}

/** POST /admin/v1/alerts/:id/acknowledge: once, with a note saying what was done; audited */
export async function acknowledgeAlert(ctx: Pick<AppContext, 'db' | 'now'>, adminId: string, alertId: string, note: string, meta: Pick<RequestMeta, 'ipHash'>): Promise<AdminAlert> {
  const row = await ctx.db.transaction(async (tx) => {
    const [a] = await tx.select().from(adminAlerts).where(eq(adminAlerts.id, alertId)).for('update')
    if (!a) throw new HttpError('NOT_FOUND', 'No such alert.')
    if (a.acknowledgedAt) throw new HttpError('INVALID_INPUT', 'This alert was already acknowledged. Reload to see the note.')
    const [updated] = await tx
      .update(adminAlerts)
      .set({ acknowledgedAt: new Date(ctx.now()), acknowledgedByAdminId: adminId, ackNote: note })
      .where(eq(adminAlerts.id, alertId))
      .returning()
    if (!updated) throw new Error(`alert ${alertId} vanished under its lock`)
    await appendAudit(tx, { adminId, action: 'alert.acknowledge', targetType: 'admin_alert', targetId: alertId, after: { kind: a.kind, note }, ipHash: meta.ipHash })
    return updated
  })
  const [by] = await ctx.db.select({ name: adminUsers.name }).from(adminUsers).where(eq(adminUsers.id, adminId))
  return toAdminAlert(row, by?.name ?? null)
}
