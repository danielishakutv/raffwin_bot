/**
 * services/admin-alerts.ts (spec 3.7 and 8.3.6): raise once per key, queue
 * deliveries after commit to admins whose role holds alerts.receive (email
 * when verified, else Telegram while a bot is configured), list and
 * acknowledge with an audited note. A schema of its own: deliveries go to
 * every admin in the schema.
 */
import { randomBytes } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { adminAlerts, adminUsers, auditLog, outboundMessages } from '../src/db/schema'
import { acknowledgeAlert, listAlerts, queueAlertDeliveries, raiseAdminAlert } from '../src/services/admin-alerts'
import { isolatedSchema, telegramId, testApp } from './helpers'

const schema = await isolatedSchema('alerts')
const { ctx, db, clock } = testApp({}, { schema })

async function admin(role: string, opts: { email?: string | null; verified?: boolean; telegram?: boolean; status?: 'active' | 'disabled' } = {}) {
  const tag = randomBytes(4).toString('hex')
  const [a] = await db
    .insert(adminUsers)
    .values({
      name: `Alert ${role} ${tag}`,
      username: `al_${tag}`,
      role,
      email: opts.email === undefined ? null : opts.email,
      emailVerifiedAt: opts.verified ? new Date(clock.now()) : null,
      telegramId: opts.telegram ? telegramId() : null,
      status: opts.status ?? 'active',
    })
    .returning()
  return a!
}

const alert = (dedupeKey?: string) =>
  raiseAdminAlert(db, { kind: 'payment_flagged', severity: 'high', title: 'A payment needs a look', body: 'Order rw_x was paid late.', data: { orderId: 'x' }, dedupeKey })

describe('admin alerts', () => {
  it('raises once per dedupe key, inside the caller transaction', async () => {
    const key = `test:${randomBytes(4).toString('hex')}`
    const first = await alert(key)
    const again = await alert(key)
    expect(first.created).toBe(true)
    expect(again).toEqual({ id: first.id, created: false })
    // Rolled back with the transaction that raised it
    await expect(
      db.transaction(async (tx) => {
        await raiseAdminAlert(tx, { kind: 'sms_daily_cap', severity: 'medium', title: 't', body: 'b', dedupeKey: 'rolled-back' })
        throw new Error('the money write failed')
      }),
    ).rejects.toThrow('the money write failed')
    expect(await db.select().from(adminAlerts).where(eq(adminAlerts.dedupeKey, 'rolled-back'))).toHaveLength(0)
  })

  it('queues one delivery per receiving admin: email when verified, Telegram only with a bot, nobody else', async () => {
    const byEmail = await admin('finance', { email: `fin.${randomBytes(3).toString('hex')}@example.com`, verified: true, telegram: true })
    const unverified = await admin('finance', { email: `unv.${randomBytes(3).toString('hex')}@example.com`, verified: false, telegram: true })
    const noContact = await admin('finance')
    const viewer = await admin('viewer', { email: `view.${randomBytes(3).toString('hex')}@example.com`, verified: true })
    const disabled = await admin('super_admin', { email: `off.${randomBytes(3).toString('hex')}@example.com`, verified: true, status: 'disabled' })
    const customRole = await admin('night_shift', { email: `ns.${randomBytes(3).toString('hex')}@example.com`, verified: true })

    // No bot on this process: the unverified admin is not reached at all
    ctx.sendTelegram = undefined
    const a1 = await alert()
    const first = await queueAlertDeliveries(ctx)
    expect(first.alerts).toBeGreaterThanOrEqual(1)
    const rows1 = await db.select().from(outboundMessages).where(eq(outboundMessages.alertId, a1.id))
    expect(rows1.map((r) => [r.adminId, r.channel])).toEqual([[byEmail.id, 'email']])
    expect(rows1[0]).toMatchObject({ purpose: 'admin_alert', status: 'pending', destination: byEmail.email, dedupeKey: `alert:${a1.id}:${byEmail.id}` })
    expect(rows1[0]!.body).toContain('Order rw_x was paid late.')

    // With a bot: Telegram for the bound admin without a verified email
    ctx.sendTelegram = async () => ({ messageId: 1 })
    const a2 = await alert()
    await queueAlertDeliveries(ctx)
    const rows2 = await db.select().from(outboundMessages).where(eq(outboundMessages.alertId, a2.id))
    expect(rows2.map((r) => `${r.adminId}:${r.channel}`).sort()).toEqual([`${byEmail.id}:email`, `${unverified.id}:telegram`].sort())
    expect(rows2.find((r) => r.channel === 'telegram')!.destination).toBe(String(unverified.telegramId))

    for (const nobody of [noContact, viewer, disabled, customRole]) {
      expect(await db.select().from(outboundMessages).where(eq(outboundMessages.adminId, nobody.id))).toHaveLength(0)
    }

    // Queued once: another pass finds nothing to do for these alerts
    const again = await queueAlertDeliveries(ctx)
    expect(again).toEqual({ alerts: 0, messages: 0 })
    const [row] = await db.select().from(adminAlerts).where(eq(adminAlerts.id, a2.id))
    expect(row!.deliveriesQueuedAt).not.toBeNull()
    ctx.sendTelegram = undefined
  })

  it('lists open alerts newest first with the open count, pages, and acknowledges once with an audited note', async () => {
    const boss = await admin('super_admin')
    const a = await alert()
    const b = await alert()
    const open = await listAlerts(ctx, { state: 'open', limit: 1 })
    expect(open.items).toHaveLength(1)
    expect(open.open).toBeGreaterThanOrEqual(2)
    expect(open.nextCursor).not.toBeNull()
    const next = await listAlerts(ctx, { state: 'open', limit: 1, cursor: open.nextCursor! })
    expect(next.items[0]!.id).not.toBe(open.items[0]!.id)
    await expect(listAlerts(ctx, { state: 'open', limit: 5, cursor: 'nonsense' })).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    const done = await acknowledgeAlert(ctx, boss.id, a.id, 'Refunded through the bank', { ipHash: null })
    expect(done).toMatchObject({ id: a.id, acknowledgedBy: boss.name, ackNote: 'Refunded through the bank' })
    expect(done.acknowledgedAt).not.toBeNull()
    await expect(acknowledgeAlert(ctx, boss.id, a.id, 'Again', { ipHash: null })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(acknowledgeAlert(ctx, boss.id, '00000000-0000-4000-8000-000000000000', 'Nothing', { ipHash: null })).rejects.toMatchObject({ code: 'NOT_FOUND' })

    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.action, 'alert.acknowledge'), eq(auditLog.targetId, a.id)))
    expect(audit).toMatchObject({ adminId: boss.id, after: { kind: 'payment_flagged', note: 'Refunded through the bank' } })

    const stillOpen = await listAlerts(ctx, { state: 'open', limit: 100 })
    expect(stillOpen.items.map((i) => i.id)).toContain(b.id)
    expect(stillOpen.items.map((i) => i.id)).not.toContain(a.id)
    expect((await listAlerts(ctx, { state: 'all', limit: 100 })).items.map((i) => i.id)).toContain(a.id)
  })

  it('an alert is never deleted', async () => {
    const a = await alert()
    await expect(db.delete(adminAlerts).where(eq(adminAlerts.id, a.id))).rejects.toThrow()
  })
})
