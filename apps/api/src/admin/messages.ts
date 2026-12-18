/**
 * Admin > Messages: notices and announcements sent by the bot, the outbox
 * they become, and the engagement settings (reminders, come-back offer,
 * streak rewards, transfer caps). Nothing here messages a player directly:
 * broadcasts and notifications are queued, and the workers send them
 * (services/notify.ts, services/worker.ts). Every write is audited.
 */
import { randomUUID } from 'node:crypto'
import { and, desc, eq, gte, inArray, isNotNull, ne, or, sql } from 'drizzle-orm'
import { maskEmail, maskPhone, normalizeEmail, normalizeNigerianPhone } from '@raffwin/shared'
import type { BroadcastBody, EngagementBody } from '@raffwin/shared/admin-schemas'
import { CHANNEL_LABELS, CLAIM_LINK_PLACEHOLDER, smsInfo, type BroadcastChannel, type BroadcastPreview } from '@raffwin/shared/messaging'
import type { AdminBroadcast, AdminEngagement, AdminNotification } from '@raffwin/shared/admin-types'
import type { Page } from '@raffwin/shared'
import type { AppContext } from '../context'
import type { Db } from '../db/client'
import {
  adminUsers,
  broadcasts,
  notifications,
  outboundMessages,
  users,
  type AdminUserRow,
  type BroadcastRow,
  type NotificationRow,
  type RaffleRow,
  type UserRow,
} from '../db/schema'
import { escapeHtml } from '../lib/html'
import { HttpError } from '../lib/http-error'
import { LOCK_KEYS, withTryLock } from '../lib/locks'
import { REMINDER_TEXTS } from '../services/engagement-messages'
import type { Tx } from '../services/ledger'
import { getTermii, getZeptoMail } from '../services/integrations'
import { sendDirect } from '../services/messaging/outbound'
import { renderEmail, renderSms } from '../services/messaging/render'
import { broadcastTelegramText, broadcastText, countRecipients, createBroadcast, openAppButton, type StoredAudience } from '../services/notify'
import { getAllSettings, putSetting } from '../services/settings'
import { appendAudit } from './audit'

type Reader = Pick<Db, 'select'>
type BroadcastKind = BroadcastRow['kind']

/* Players by handle ---------------------------------------------------------- */

/** "@Ada_Obi" -> "ada_obi"; Telegram ids stay digits; emails lower-case */
export function normaliseHandle(handle: string): string {
  return handle.trim().replace(/^@/, '').toLowerCase()
}

const TELEGRAM_ID = /^[0-9]{5,15}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** What kind of handle an admin typed: a player id, a phone, an email, a Telegram id or a username */
function handleKind(h: string): { kind: 'id' | 'phone' | 'email' | 'telegram' | 'name'; value: string } {
  if (UUID.test(h)) return { kind: 'id', value: h }
  if (h.includes('@')) return { kind: 'email', value: h }
  // A phone: +234... or a leading 0 (spec 8.4.6); a bare string of digits is a Telegram id as before
  if (/^\+?234\d{10}$/.test(h) || /^0[789][01]\d{8}$/.test(h)) {
    const phone = normalizeNigerianPhone(h)
    if (phone) return { kind: 'phone', value: phone }
  }
  if (TELEGRAM_ID.test(h)) return { kind: 'telegram', value: h }
  return { kind: 'name', value: h }
}

/**
 * Resolves what an admin typed (player id, Raffle Win username, phone with
 * +234 or a leading 0, email, Telegram username with or without @, or a
 * Telegram id) to players. Raffle Win usernames win over Telegram usernames;
 * a Telegram username two accounts share (one of them stale) resolves to
 * nobody rather than to a guess.
 */
export async function resolvePlayers(
  db: Reader,
  handles: string[],
): Promise<{ found: Map<string, UserRow>; missing: string[] }> {
  const wanted = [...new Set(handles.map(normaliseHandle).filter(Boolean))]
  const kinds = wanted.map((h) => ({ h, ...handleKind(h) }))
  const of = (k: string) => kinds.filter((x) => x.kind === k).map((x) => x.value)
  const ids = of('id')
  const phones = of('phone')
  const emails = of('email')
  const tgIds = of('telegram').map(Number)
  const names = of('name')
  const rows = wanted.length
    ? await db
        .select()
        .from(users)
        .where(
          or(
            ids.length ? inArray(users.id, ids) : undefined,
            phones.length ? inArray(users.phone, phones) : undefined,
            emails.length ? inArray(sql`lower(${users.email})`, emails) : undefined,
            tgIds.length ? inArray(users.telegramId, tgIds) : undefined,
            names.length ? inArray(users.username, names) : undefined,
            names.length ? inArray(sql`lower(${users.tgUsername})`, names) : undefined,
          ),
        )
    : []
  const found = new Map<string, UserRow>()
  const missing: string[] = []
  for (const k of kinds) {
    let match: UserRow | undefined
    if (k.kind === 'id') match = rows.find((u) => u.id === k.value)
    else if (k.kind === 'phone') match = rows.find((u) => u.phone === k.value)
    else if (k.kind === 'email') match = rows.find((u) => u.email?.toLowerCase() === k.value)
    else if (k.kind === 'telegram') match = rows.find((u) => u.telegramId === Number(k.value))
    else {
      match =
        rows.find((u) => u.username === k.value) ??
        (() => {
          const byTg = rows.filter((u) => u.tgUsername?.toLowerCase() === k.value)
          return byTg.length === 1 ? byTg[0] : undefined
        })()
    }
    if (match) found.set(k.h, match)
    else missing.push(k.h)
  }
  return { found, missing }
}

/* Shapes ---------------------------------------------------------------------- */

export function toAdminNotification(n: NotificationRow, username: string | null): AdminNotification {
  return {
    id: n.id,
    kind: n.kind,
    channel: n.channel,
    templateKey: n.templateKey,
    username,
    text: n.text,
    status: n.status,
    attempts: n.attempts,
    error: n.error,
    notBefore: n.notBefore.toISOString(),
    sentAt: n.sentAt?.toISOString() ?? null,
    createdAt: n.createdAt.toISOString(),
  }
}

const TEST_LABEL = 'Test: only to you'

export function audienceLabel(b: Pick<BroadcastRow, 'audience' | 'refType' | 'kind'>): string {
  const a = b.audience as StoredAudience
  if (b.refType === 'test') return TEST_LABEL
  switch (a.type) {
    case 'all':
      return b.kind === 'raffle_new' ? 'Everyone with new raffle alerts on' : 'Everyone'
    case 'no_phone':
      return 'Players without a phone number'
    case 'inactive':
      return `Inactive ${a.days}+ day${a.days === 1 ? '' : 's'}`
    case 'users': {
      const n = a.userIds.length
      if (b.kind === 'raffle_cancelled') return `The raffle's ${n} entrant${n === 1 ? '' : 's'}`
      return `${n} named player${n === 1 ? '' : 's'}`
    }
    case 'telegram_unclaimed':
      return 'Telegram players without a password yet'
    case 'has_balance':
      return 'Players holding Raffs'
    default:
      return 'Unknown audience'
  }
}

type ChannelCounts = { total: number; sent: number; failed: number; skipped: number; pending: number }

async function toAdminBroadcasts(ctx: AppContext, rows: { b: BroadcastRow; createdBy: string | null }[]): Promise<AdminBroadcast[]> {
  if (rows.length === 0) return []
  const counts = await ctx.db
    .select({
      id: notifications.broadcastId,
      channel: notifications.channel,
      total: sql<number>`count(*)::int`,
      sent: sql<number>`count(*) filter (where ${notifications.status} = 'sent')::int`,
      failed: sql<number>`count(*) filter (where ${notifications.status} = 'failed')::int`,
      // Not attempted: stopped by an admin, blocked the bot, suspended. Not a failure.
      skipped: sql<number>`count(*) filter (where ${notifications.status} = 'skipped')::int`,
      pending: sql<number>`count(*) filter (where ${notifications.status} in ('pending', 'sending'))::int`,
    })
    .from(notifications)
    .where(inArray(notifications.broadcastId, rows.map((r) => r.b.id)))
    .groupBy(notifications.broadcastId, notifications.channel)
  const byId = new Map<string, { all: ChannelCounts; byChannel: NonNullable<AdminBroadcast['byChannel']> }>()
  for (const c of counts) {
    if (!c.id) continue
    const entry = byId.get(c.id) ?? { all: { total: 0, sent: 0, failed: 0, skipped: 0, pending: 0 }, byChannel: {} }
    entry.byChannel[c.channel] = { total: c.total, sent: c.sent, failed: c.failed, skipped: c.skipped, pending: c.pending }
    for (const k of ['total', 'sent', 'failed', 'skipped', 'pending'] as const) entry.all[k] += c[k]
    byId.set(c.id, entry)
  }
  return rows.map(({ b, createdBy }) => {
    const c = byId.get(b.id)
    return {
      id: b.id,
      kind: b.kind,
      title: b.title,
      text: b.text,
      openButton: b.openButton,
      channels: b.channels,
      smsText: b.smsText,
      emailSubject: b.emailSubject,
      claimLink: b.claimLink,
      audienceLabel: audienceLabel(b),
      status: b.status,
      total: b.total,
      sent: c?.all.sent ?? 0,
      failed: c?.all.failed ?? 0,
      skipped: c?.all.skipped ?? 0,
      pending: c?.all.pending ?? 0,
      byChannel: c?.byChannel ?? {},
      createdBy,
      createdAt: b.createdAt.toISOString(),
      finishedAt: b.finishedAt?.toISOString() ?? null,
    }
  })
}

const creatorName = sql<string | null>`(select a.name from ${adminUsers} a where a.id = "broadcasts"."created_by_admin_id")`

export async function listBroadcasts(ctx: AppContext): Promise<AdminBroadcast[]> {
  const rows = await ctx.db
    .select({ b: broadcasts, createdBy: creatorName })
    .from(broadcasts)
    .orderBy(desc(broadcasts.createdAt))
    .limit(50)
  return toAdminBroadcasts(ctx, rows)
}

export async function getBroadcast(ctx: AppContext, id: string): Promise<AdminBroadcast> {
  const rows = await ctx.db.select({ b: broadcasts, createdBy: creatorName }).from(broadcasts).where(eq(broadcasts.id, id))
  if (!rows[0]) throw new HttpError('NOT_FOUND', 'No such broadcast.')
  return (await toAdminBroadcasts(ctx, rows))[0] as AdminBroadcast
}

/* Sending --------------------------------------------------------------------- */

/** The audience as stored: named players resolved to ids (every handle must match, or nothing is sent) */
async function storedAudience(ctx: AppContext, body: BroadcastBody): Promise<StoredAudience> {
  if (body.audience.type !== 'users') return body.audience
  const { found, missing } = await resolvePlayers(ctx.db, body.audience.users)
  if (missing.length) {
    const list = missing.map((h) => (TELEGRAM_ID.test(h) || h.includes('@') || UUID.test(h) ? h : `@${h}`)).join(', ')
    throw new HttpError('INVALID_INPUT', `No Raffle Win player found for: ${list}. Check the spelling, or use their phone, email or player id.`, {
      'audience.users': `Not found: ${list}`,
    })
  }
  return { type: 'users', userIds: [...new Set([...found.values()].map((u) => u.id))] }
}

/** The refusals the body schema cannot see (spec 3.5, 8.3.1) */
function checkBroadcast(body: BroadcastBody): void {
  // Outside an account-link broadcast the placeholder would reach players as the raw text
  if (!body.claimLink) {
    const holding = (
      [
        ['title', body.title],
        ['text', body.text],
        ['smsText', body.smsText],
        ['emailSubject', body.emailSubject],
      ] as const
    ).filter(([, v]) => v?.includes(CLAIM_LINK_PLACEHOLDER))
    if (holding.length) {
      throw new HttpError(
        'INVALID_INPUT',
        `${CLAIM_LINK_PLACEHOLDER} works only in an account-link message. Tick "Include each person's account link", or take it out.`,
        Object.fromEntries(holding.map(([field]) => [field, `Take out ${CLAIM_LINK_PLACEHOLDER}`])),
      )
    }
  }
  if (body.claimLink) {
    if (!(body.channels.length === 1 && body.channels[0] === 'telegram')) {
      throw new HttpError('INVALID_INPUT', 'Account links can only go by Telegram, on its own.', { claimLink: 'Telegram only' })
    }
    if (body.audience.type !== 'telegram_unclaimed') {
      throw new HttpError('INVALID_INPUT', 'Account links go only to Telegram players without a password yet. Choose that audience.', {
        claimLink: 'Needs the audience "Telegram players without a password yet"',
      })
    }
  }
}

/**
 * A notice or announcement from an admin, on exactly the channels ticked
 * (spec 3.5, 8.3.3). test = only to the admin (sendTest).
 */
export async function createAdminBroadcast(ctx: AppContext, admin: AdminUserRow, body: BroadcastBody): Promise<AdminBroadcast> {
  checkBroadcast(body)
  if (body.test) return sendTest(ctx, admin, body)
  const audience = await storedAudience(ctx, body)

  const id = await ctx.db.transaction(async (tx) => {
    const b = await createBroadcast(tx, {
      kind: 'announcement',
      title: body.title,
      text: body.text,
      openButton: body.openButton,
      audience,
      adminId: admin.id,
      channels: [...body.channels],
      smsText: body.channels.includes('sms') ? (body.smsText ?? null) : null,
      emailSubject: body.channels.includes('email') ? (body.emailSubject ?? null) : null,
      claimLink: body.claimLink,
    })
    await appendAudit(tx, {
      adminId: admin.id,
      action: 'broadcast.create',
      targetType: 'broadcast',
      targetId: b.id,
      // The placeholder, never a link: links are minted only as each message goes out
      after: {
        title: body.title,
        text: body.text,
        openButton: body.openButton,
        audience: audienceLabel(b),
        userIds: audience.type === 'users' ? audience.userIds : undefined,
        channels: body.channels,
        smsText: b.smsText,
        emailSubject: b.emailSubject,
        claimLink: body.claimLink,
      },
    })
    return b.id
  })
  return getBroadcast(ctx, id)
}

/* Preview (spec 3.5) ------------------------------------------------------------------ */

/** The SMS each recipient would get: the admin's text plus the app link when the button is on */
function smsPreviewText(ctx: AppContext, body: BroadcastBody): string {
  const button = body.openButton ? openAppButton(ctx) : null
  return renderSms({ html: escapeHtml(body.smsText ?? ''), buttons: button ? [[button]] : null }, { appUrl: ctx.config.PUBLIC_APP_URL }).text
}

/**
 * POST /admin/v1/broadcasts/preview: how many players each ticked channel
 * reaches now, the SMS pages and units, and what deserves a second look.
 */
export async function previewBroadcast(ctx: AppContext, body: BroadcastBody): Promise<BroadcastPreview> {
  checkBroadcast(body)
  const audience = await storedAudience(ctx, body)
  const counted = await countRecipients(ctx, { audience, kind: 'announcement', refType: null, refId: null, channels: [...body.channels] })
  const recipients: BroadcastPreview['recipients'] = { inapp: 0, telegram: 0, sms: 0, email: 0 }
  for (const c of body.channels) recipients[c] = counted[c]

  const warnings: string[] = []
  let sms = { pages: 0, units: 0 }
  if (body.channels.includes('sms')) {
    const text = smsPreviewText(ctx, body)
    const info = smsInfo(text)
    sms = { pages: info.pages, units: info.pages * recipients.sms }
    if (!(await getTermii(ctx))) warnings.push('SMS is not set up (Settings > Integrations > Termii), so no text message would be sent.')
    if (recipients.sms > 0) {
      warnings.push(
        `This sends ${recipients.sms.toLocaleString('en-NG')} text message${recipients.sms === 1 ? '' : 's'} of ${info.pages} page${info.pages === 1 ? '' : 's'}: ${sms.units.toLocaleString('en-NG')} unit${sms.units === 1 ? '' : 's'} in all, each paid for.`,
      )
    }
    if (info.nonGsm) warnings.push(`The character "${info.nonGsm}" makes every page of the text hold 70 characters instead of 160. Replace it to pay for fewer pages.`)
  }
  if (body.channels.includes('email') && !(await getZeptoMail(ctx))) {
    warnings.push('Email is not set up (Settings > Integrations > ZeptoMail), so no email would be sent.')
  }
  if (body.channels.includes('telegram') && !ctx.config.BOT_TOKEN) {
    warnings.push('This server has no Telegram bot, so nothing would go by Telegram.')
  }
  if (body.claimLink && !ctx.config.PUBLIC_APP_URL) {
    warnings.push('This server has no public address (PUBLIC_APP_URL), so account links cannot be made and those messages would be skipped.')
  }
  for (const c of body.channels) {
    if (recipients[c] === 0) warnings.push(`Nobody in this audience can be reached by ${CHANNEL_LABELS[c]}.`)
  }
  return { recipients, sms, warnings }
}

/* Test send ---------------------------------------------------------------------------- */

/** Where the admin's own test goes on each channel; null = nowhere to send it */
async function testDestinations(ctx: AppContext, admin: AdminUserRow, body: BroadcastBody) {
  const phone = body.testPhone ? normalizeNigerianPhone(body.testPhone) : admin.phone
  if (body.testPhone && !phone) throw new HttpError('INVALID_INPUT', 'That is not a Nigerian mobile number.', { testPhone: 'Not a Nigerian mobile number' })
  const email = body.testEmail ? normalizeEmail(body.testEmail) : admin.email
  if (body.testEmail && !email) throw new HttpError('INVALID_INPUT', 'That email does not look right.', { testEmail: 'Check the address' })
  // The admin's own player account, for the inbox: bound by Telegram, or the same verified email
  const [player] = await ctx.db
    .select({ id: users.id })
    .from(users)
    .where(
      or(
        admin.telegramId !== null ? eq(users.telegramId, admin.telegramId) : undefined,
        admin.email ? eq(sql`lower(${users.email})`, admin.email.toLowerCase()) : undefined,
      ),
    )
    .limit(1)
  return { phone, email, telegramId: admin.telegramId, playerId: admin.telegramId !== null || admin.email ? (player?.id ?? null) : null }
}

/**
 * Paid test messages (SMS and email) one admin may send in an hour. A test may
 * go to any number or address typed in, so without a cap any role with
 * messages.send could send paid texts from the brand's sender id in a loop.
 */
export const TEST_SENDS_PER_HOUR = 10

async function refuseTooManyTests(ctx: AppContext, adminId: string, paid: number): Promise<void> {
  if (paid === 0) return
  // created_at is the database's clock, like the rows it counts (sendDirect)
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(outboundMessages)
    .where(and(eq(outboundMessages.adminId, adminId), eq(outboundMessages.refType, 'broadcast_test'), sql`${outboundMessages.createdAt} > now() - interval '1 hour'`))
  const sent = row?.n ?? 0
  if (sent + paid > TEST_SENDS_PER_HOUR) {
    throw new HttpError(
      'RATE_LIMITED',
      `You have sent ${sent} test text${sent === 1 ? '' : 's'} and emails in the last hour; the limit is ${TEST_SENDS_PER_HOUR}. Try again later, or send the broadcast itself.`,
    )
  }
}

/**
 * A test goes only to the admin, at once, on each ticked channel: the inbox
 * of their own player account, their Telegram, their phone or testPhone,
 * their email or testEmail. Sent directly (recorded in outbound_messages), so
 * the answer already says what happened. An account link is never minted for
 * a test: the message shows where it would go.
 */
async function sendTest(ctx: AppContext, admin: AdminUserRow, body: BroadcastBody): Promise<AdminBroadcast> {
  const to = await testDestinations(ctx, admin, body)
  const paid = (body.channels.includes('sms') && to.phone ? 1 : 0) + (body.channels.includes('email') && to.email ? 1 : 0)
  if (paid === 0) return sendTestNow(ctx, admin, body, to)
  // The count and the sends it allows happen under one lock per admin, or parallel tests would all read
  // the same count and all send. A try-lock: the sends go through other pooled connections (lib/locks.ts)
  return withTryLock(ctx.db, LOCK_KEYS.adminTestSendsSpace, admin.id, TEST_BUSY, async () => {
    await refuseTooManyTests(ctx, admin.id, paid)
    return sendTestNow(ctx, admin, body, to)
  })
}

const TEST_BUSY = 'Another test of yours is still being sent. Try again in a moment.'

async function sendTestNow(ctx: AppContext, admin: AdminUserRow, body: BroadcastBody, to: Awaited<ReturnType<typeof testDestinations>>): Promise<AdminBroadcast> {
  const button = body.openButton ? openAppButton(ctx) : null
  const buttons = button ? [[button]] : null
  const html = broadcastTelegramText({ title: body.title, text: body.text, claimLink: body.claimLink }).split(CLAIM_LINK_PLACEHOLDER).join('(each person gets their own account link here)')
  const byChannel: NonNullable<AdminBroadcast['byChannel']> = {}
  const outcome: Record<string, string> = {}
  const tally = (channel: BroadcastChannel, result: 'sent' | 'failed' | 'skipped', note: string) => {
    byChannel[channel] = { total: 1, sent: result === 'sent' ? 1 : 0, failed: result === 'failed' ? 1 : 0, skipped: result === 'skipped' ? 1 : 0, pending: 0 }
    outcome[channel] = note
  }
  const common = { purpose: 'test' as const, adminId: admin.id, refType: 'broadcast_test', toName: admin.name }

  for (const channel of body.channels) {
    if (channel === 'inapp') {
      if (!to.playerId) {
        tally(channel, 'skipped', 'You have no player account to show it in.')
        continue
      }
      await ctx.db.insert(notifications).values({
        userId: to.playerId,
        channel: 'inapp',
        kind: 'announcement',
        title: body.title.trim() || null,
        text: broadcastText(body),
        buttons,
        status: 'sent',
        sentAt: new Date(ctx.now()),
        dedupeKey: `test:${randomUUID()}`,
      })
      tally(channel, 'sent', 'In your inbox.')
    } else if (channel === 'telegram') {
      if (to.telegramId === null) {
        tally(channel, 'skipped', 'Your admin account has no Telegram account bound.')
        continue
      }
      const send = ctx.channels.telegram
      if (!send) {
        tally(channel, 'skipped', 'This server has no Telegram bot.')
        continue
      }
      try {
        await send(to.telegramId, html, { html: true, buttons: buttons ?? undefined })
        tally(channel, 'sent', 'Sent to your Telegram.')
      } catch (error) {
        ctx.log.warn({ err: error, adminId: admin.id }, 'test broadcast: the bot could not message the admin')
        tally(channel, 'failed', 'The bot could not message your Telegram account. Open the bot, press Start, then try again.')
      }
    } else if (channel === 'sms') {
      if (!to.phone) {
        tally(channel, 'skipped', 'No phone to send it to: add one to your admin account or type one in.')
        continue
      }
      const r = await sendDirect(ctx, { ...common, channel: 'sms', destination: to.phone, body: smsPreviewText(ctx, body) })
      tally(channel, r.ok ? 'sent' : 'failed', r.ok ? 'Text message sent.' : r.error.message)
    } else {
      if (!to.email) {
        tally(channel, 'skipped', 'No email to send it to: add one to your admin account or type one in.')
        continue
      }
      const mail = renderEmail({ html: broadcastText(body), buttons, subject: body.emailSubject ?? body.title }, { appUrl: ctx.config.PUBLIC_APP_URL })
      const r = await sendDirect(ctx, { ...common, channel: 'email', destination: to.email, subject: mail.subject, body: mail.text, email: mail })
      tally(channel, r.ok ? 'sent' : 'failed', r.ok ? 'Email sent.' : r.error.message)
    }
  }
  if (Object.values(byChannel).every((c) => c.skipped === 1)) {
    throw new HttpError('INVALID_INPUT', `The test could not go anywhere. ${Object.values(outcome).join(' ')}`)
  }
  await ctx.db.transaction((tx) =>
    appendAudit(tx, {
      adminId: admin.id,
      action: 'broadcast.test',
      targetType: 'admin',
      targetId: admin.id,
      // Where it went, masked: a test may go to any number or address typed in
      after: {
        title: body.title,
        channels: body.channels,
        outcome,
        to: {
          phone: body.channels.includes('sms') && to.phone ? maskPhone(to.phone) : null,
          email: body.channels.includes('email') && to.email ? maskEmail(to.email) : null,
          typedIn: Boolean(body.testPhone || body.testEmail),
        },
      },
    }),
  )
  const now = new Date(ctx.now()).toISOString()
  const sum = (k: keyof ChannelCounts) => Object.values(byChannel).reduce((n, c) => n + c[k], 0)
  return {
    id: randomUUID(),
    kind: 'announcement',
    title: body.title,
    text: body.text,
    openButton: body.openButton,
    channels: [...body.channels],
    smsText: body.smsText ?? null,
    emailSubject: body.emailSubject ?? null,
    claimLink: body.claimLink,
    audienceLabel: `${TEST_LABEL}. ${Object.values(outcome).join(' ')}`,
    status: 'done',
    total: sum('total'),
    sent: sum('sent'),
    failed: sum('failed'),
    skipped: sum('skipped'),
    pending: 0,
    byChannel,
    createdBy: admin.name,
    createdAt: now,
    finishedAt: now,
  }
}

/** Stops a broadcast: no more players are queued, and messages not yet sent are skipped ('cancelled'). */
export async function cancelBroadcast(ctx: AppContext, adminId: string, id: string): Promise<AdminBroadcast> {
  await ctx.db.transaction(async (tx) => {
    const [b] = await tx.select().from(broadcasts).where(eq(broadcasts.id, id)).for('update')
    if (!b) throw new HttpError('NOT_FOUND', 'No such broadcast.')
    if (b.status === 'done' || b.status === 'cancelled') {
      throw new HttpError('INVALID_INPUT', b.status === 'done' ? 'This broadcast has already been sent to everyone.' : 'This broadcast is already cancelled.')
    }
    const skipped = await stopBroadcast(tx, b.id, new Date(ctx.now()))
    await appendAudit(tx, {
      adminId,
      action: 'broadcast.cancel',
      targetType: 'broadcast',
      targetId: b.id,
      before: { status: b.status, total: b.total },
      after: { status: 'cancelled', skipped },
    })
  })
  return getBroadcast(ctx, id)
}

/**
 * Cancelled + every pending message skipped. A message a sender has already
 * claimed ('sending') finishes: it may be on its way to Telegram right now.
 */
async function stopBroadcast(tx: Tx, broadcastId: string, at: Date): Promise<number> {
  await tx.update(broadcasts).set({ status: 'cancelled', finishedAt: at }).where(eq(broadcasts.id, broadcastId))
  const skipped = await tx
    .update(notifications)
    .set({ status: 'skipped', error: 'cancelled', lockedAt: null })
    .where(and(eq(notifications.broadcastId, broadcastId), eq(notifications.status, 'pending')))
    .returning({ id: notifications.id })
  return skipped.length
}

/** Cancels the still-running broadcasts about something (e.g. a raffle's alert once it is unpublished). */
export async function cancelBroadcastsFor(
  tx: Tx,
  ref: { type: string; id: string },
  kinds: BroadcastKind[],
  at: Date,
): Promise<number> {
  const running = await tx
    .select({ id: broadcasts.id })
    .from(broadcasts)
    .where(
      and(
        eq(broadcasts.refType, ref.type),
        eq(broadcasts.refId, ref.id),
        inArray(broadcasts.kind, kinds),
        inArray(broadcasts.status, ['fanning_out', 'sending']),
      ),
    )
    .for('update')
  for (const b of running) await stopBroadcast(tx, b.id, at)
  return running.length
}

/* Raffle alerts ---------------------------------------------------------------- */

const LAGOS_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lagos',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
})

/**
 * A raffle just opened: everyone with new raffle alerts on hears about it
 * (the fan-out filters on that feature). Once per raffle: re-opening one that
 * was unpublished does not alert again unless its first alert was stopped.
 */
export async function announceRaffleOpened(
  tx: Tx,
  raffle: Pick<RaffleRow, 'id' | 'prizeName' | 'entryPriceRaffs' | 'deadline'>,
  prizeCount: number,
  adminId: string | null,
): Promise<string | null> {
  const [earlier] = await tx
    .select({ id: broadcasts.id })
    .from(broadcasts)
    .where(and(eq(broadcasts.kind, 'raffle_new'), eq(broadcasts.refType, 'raffle'), eq(broadcasts.refId, raffle.id), ne(broadcasts.status, 'cancelled')))
  if (earlier) return null
  const price = raffle.entryPriceRaffs
  const lines = [
    `One entry: ${price.toLocaleString('en-NG')} Raff${price === 1 ? '' : 's'}.${prizeCount > 1 ? ` ${prizeCount} prizes to win.` : ''}`,
    `Entries close ${LAGOS_TIME.format(raffle.deadline)} (Lagos time).`,
    '',
    'Tap below to enter.',
  ]
  const b = await createBroadcast(tx, {
    kind: 'raffle_new',
    title: `New raffle: ${raffle.prizeName}`,
    text: lines.join('\n'),
    openButton: true,
    audience: { type: 'all' },
    refType: 'raffle',
    refId: raffle.id,
    adminId,
  })
  return b.id
}

/**
 * A cancelled raffle's entrants hear that it was cancelled and that every
 * Raff they spent on it is back in their balance (cancelRaffle refunds each
 * entry in full). Nobody entered = no message. Its new-raffle alert, if still
 * going out, is stopped.
 */
/**
 * Why the draw refunded a raffle instead of drawing it: too few entries, or (winner
 * conditions) no ticket's owner met them at the draw
 */
export type NotDrawn = { sold: number; need: number } | { noWinner: true }

export async function announceRaffleCancelled(
  tx: Tx,
  raffle: Pick<RaffleRow, 'id' | 'prizeName'>,
  entrantIds: string[],
  adminId: string | null,
  at: Date,
  notReached?: NotDrawn,
): Promise<string | null> {
  await cancelBroadcastsFor(tx, { type: 'raffle', id: raffle.id }, ['raffle_new'], at)
  const userIds = [...new Set(entrantIds)]
  if (userIds.length === 0) return null
  const b = await createBroadcast(tx, {
    kind: 'raffle_cancelled',
    title: notReached ? `Not drawn: ${raffle.prizeName}` : `Raffle cancelled: ${raffle.prizeName}`,
    text: notReached && 'noWinner' in notReached
      ? `The ${raffle.prizeName} raffle closed, but no ticket's owner met its winner conditions at the draw, so nobody could win it. Every Raff you spent on it has been refunded to your Raffle Win balance, in full.\n\nTap below to see your balance and the raffles still open.`
      : notReached
      ? `The ${raffle.prizeName} raffle closed with ${notReached.sold} ${notReached.sold === 1 ? 'entry' : 'entries'}. A draw needs at least ${notReached.need}, so it was not drawn. Every Raff you spent on it has been refunded to your Raffle Win balance, in full.\n\nTap below to see your balance and the raffles still open.`
      : `The ${raffle.prizeName} raffle has been cancelled. Every Raff you spent on entries in it has been refunded to your Raffle Win balance, in full.\n\nWe are sorry about this. Tap below to see your balance and the raffles still open.`,
    openButton: true,
    audience: { type: 'users', userIds },
    refType: 'raffle',
    refId: raffle.id,
    adminId,
  })
  return b.id
}

/* Outbox ------------------------------------------------------------------------ */

export const NOTIFICATION_STATUSES = ['pending', 'sending', 'sent', 'failed', 'skipped'] as const

export async function listNotifications(
  ctx: AppContext,
  q: { cursor?: string; limit: number; kind?: NotificationRow['kind']; status?: NotificationRow['status']; userId?: string; channel?: NotificationRow['channel'] },
): Promise<Page<AdminNotification>> {
  // Cursor "<iso ms>|<id>", newest first; created_at has microseconds, so compare at milliseconds with the id as tie-break
  const [iso, id] = (q.cursor ?? '').split('|')
  const before = q.cursor ? { at: new Date(iso ?? ''), id: id ?? '' } : null
  if (before && (Number.isNaN(before.at.getTime()) || !/^[0-9a-f-]{36}$/.test(before.id))) {
    throw new HttpError('INVALID_INPUT', 'Malformed cursor.')
  }
  const at = sql`date_trunc('milliseconds', ${notifications.createdAt})`
  const rows = await ctx.db
    .select({ n: notifications, username: users.username })
    .from(notifications)
    .leftJoin(users, eq(users.id, notifications.userId))
    .where(
      and(
        before ? sql`(${at}, ${notifications.id}) < (${before.at.toISOString()}::timestamptz, ${before.id}::uuid)` : undefined,
        q.kind ? eq(notifications.kind, q.kind) : undefined,
        q.status ? eq(notifications.status, q.status) : undefined,
        q.userId ? eq(notifications.userId, q.userId) : undefined,
        q.channel ? eq(notifications.channel, q.channel) : undefined,
      ),
    )
    .orderBy(desc(at), desc(notifications.id))
    .limit(q.limit + 1)
  const page = rows.slice(0, q.limit)
  const last = page[page.length - 1]
  return {
    items: page.map((r) => toAdminNotification(r.n, r.username)),
    nextCursor: rows.length > q.limit && last ? `${last.n.createdAt.toISOString()}|${last.n.id}` : null,
  }
}

/* Engagement settings ------------------------------------------------------------ */

const ENGAGEMENT_KEYS = {
  reminderMinHours: 'engagement.reminder_min_hours',
  reminderMaxHours: 'engagement.reminder_max_hours',
  maxRemindersPerSpell: 'engagement.max_reminders_per_spell',
  quietStartHour: 'engagement.quiet_start_hour',
  quietEndHour: 'engagement.quiet_end_hour',
  comebackAfterHours: 'engagement.comeback_after_hours',
  comebackRaffs: 'engagement.comeback_raffs',
  comebackCooldownDays: 'engagement.comeback_cooldown_days',
  streakRewards: 'streak.rewards',
  transferMinRaffs: 'transfers.min_raffs',
  transferDailyMaxRaffs: 'transfers.daily_max_raffs',
  emailKinds: 'messaging.email_kinds',
  smsKinds: 'messaging.sms_kinds',
} as const satisfies Record<keyof EngagementBody, string>

type EngagementValues = Omit<AdminEngagement, 'reminderTexts' | 'outbox'>

async function engagementValues(db: Reader): Promise<EngagementValues> {
  const all = await getAllSettings(db)
  return Object.fromEntries(Object.entries(ENGAGEMENT_KEYS).map(([field, key]) => [field, all[key]])) as unknown as EngagementValues
}

export async function getEngagement(ctx: AppContext): Promise<AdminEngagement> {
  const dayAgo = new Date(ctx.now() - 86_400_000)
  const [o] = await ctx.db
    .select({
      pending: sql<number>`count(*) filter (where ${notifications.status} in ('pending', 'sending'))::int`,
      sent: sql<number>`count(*) filter (where ${notifications.sentAt} >= ${dayAgo})::int`,
      failed: sql<number>`count(*) filter (where ${notifications.status} = 'failed' and ${notifications.createdAt} >= ${dayAgo})::int`,
    })
    .from(notifications)
  const [blocked] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(users).where(isNotNull(users.botBlockedAt))
  return {
    ...(await engagementValues(ctx.db)),
    reminderTexts: REMINDER_TEXTS.map((r) => ({ key: r.key, text: r.text })),
    outbox: { pending: o?.pending ?? 0, sentLast24h: o?.sent ?? 0, failedLast24h: o?.failed ?? 0, blockedPlayers: blocked?.n ?? 0 },
  }
}

export async function putEngagement(ctx: AppContext, adminId: string, body: EngagementBody): Promise<AdminEngagement> {
  const before = await engagementValues(ctx.db)
  await ctx.db.transaction(async (tx) => {
    for (const [field, key] of Object.entries(ENGAGEMENT_KEYS) as [keyof EngagementBody, (typeof ENGAGEMENT_KEYS)[keyof EngagementBody]][]) {
      // The channel lists are optional in the body: left out, they stay as they are
      if (body[field] === undefined) continue
      await putSetting(tx, key, body[field] as never, adminId)
    }
    await appendAudit(tx, { adminId, action: 'settings.engagement', targetType: 'settings', before, after: body })
  })
  return getEngagement(ctx)
}

/** For the overview: messages sent in the last 24 h and still waiting. */
export async function outboxTotals(db: Reader, since: Date): Promise<{ sentLast24h: number; pending: number }> {
  const [o] = await db
    .select({
      sent: sql<number>`count(*) filter (where ${notifications.sentAt} >= ${since})::int`,
      pending: sql<number>`count(*) filter (where ${notifications.status} in ('pending', 'sending'))::int`,
    })
    .from(notifications)
    .where(or(gte(notifications.sentAt, since), inArray(notifications.status, ['pending', 'sending'])))
  return { sentLast24h: o?.sent ?? 0, pending: o?.pending ?? 0 }
}
