/**
 * The player outbox. Nothing in the API messages a player directly: it queues
 * a notification (enqueue) or a broadcast to many players (createBroadcast),
 * and the workers (services/worker.ts) do the rest. One message becomes one
 * row per channel the player can be reached on (spec 3.3): inapp (the inbox,
 * stored already sent), telegram, sms, email.
 *
 *   fanOutOnce      broadcast -> rows per matching player and channel, in batches
 *   sendPendingOnce due telegram rows -> Telegram, at a pace it accepts, with
 *                   every outcome recorded on the row (sent, retried, failed, skipped);
 *                   personal messages first, and a 429 pauses every Telegram sender
 *   sms and email rows are sent by services/messaging/outbound-loop.ts
 *
 * Rows are never deleted, so the admin can always see what a player was sent
 * and why something did not arrive.
 */
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, sql, type SQL } from 'drizzle-orm'
import type { AppContext } from '../context'
import type { Db } from '../db/client'
import {
  broadcasts,
  entries,
  notifications,
  raffles,
  settings,
  users,
  type BroadcastRow,
  type NotificationButton,
  type NotificationRow,
} from '../db/schema'
import {
  CLAIM_LINK_PLACEHOLDER,
  DEFAULT_EMAIL_KINDS,
  DEFAULT_SMS_KINDS,
  NO_INBOX_KINDS,
  NOTIFICATION_CHANNELS,
  isMarketing,
  type NotificationChannel,
} from '@raffwin/shared/messaging'
import { escapeHtml } from '../lib/html'
import { mintClaimLink } from './messaging/claim-links'
import { afterQuietHours, engagementSettings, inQuietHours, type EngagementSettings } from './engagement'
import { featureSql } from './features'
import { mayEnterSql } from './tags'

type Writer = Pick<Db, 'insert'>
/** The database or a transaction: enqueue writes with one raw statement */
type Executor = Pick<Db, 'execute'>
type NotificationKind = NotificationRow['kind']
type BroadcastKind = BroadcastRow['kind']

/* Queueing ------------------------------------------------------------------- */

export interface EnqueueInput {
  userId: string
  kind: NotificationKind
  /** Telegram HTML, already escaped (lib/html.ts) */
  text: string
  /** Plain-text heading for the inbox and the email subject (spec 3.3) */
  title?: string | null
  buttons?: NotificationButton[][] | null
  /** Where the message leads: an in-app path such as /wallet (spec 3.3) */
  link?: string | null
  /** Which reminder text or template produced it (r01.., ...) */
  templateKey?: string | null
  /** One message per player per key and channel, e.g. transfer:<id>; a second enqueue is a no-op */
  dedupeKey?: string | null
  /** Not sent (or shown in the inbox) before this (quiet hours); default now */
  notBefore?: Date
  broadcastId?: string | null
}

/**
 * queued      at least one row was written
 * duplicate   every channel the player can be reached on already has one with this dedupe key
 * unreachable nothing was written: no such player, or no channel reaches them for this kind
 *             (a reminder to a player with no Telegram and no email that takes it)
 */
export type EnqueueResult = 'queued' | 'duplicate' | 'unreachable'

/**
 * How the channels of one message are chosen (spec 3.3, 8.3.2, 8.3.3).
 *   automatic  everything the system sends on its own: the routing table below
 *   explicit   an admin announcement: exactly the channels ticked, to every member
 *              with that contact, whatever messaging.*_kinds say
 */
export interface RouteSpec {
  kind: NotificationKind
  /** A broadcast's raffle_soon and raffle_drawn count as marketing */
  fromBroadcast: boolean
  /** null = automatic */
  explicit: readonly NotificationChannel[] | null
}

/**
 * The condition each channel puts on a recipient, over the CTE `r` (a users
 * row: id, telegram_id, email, phone, password_hash, bot_blocked_at,
 * contact_email) and `k` (the email and sms kind lists from settings). null =
 * the channel is not used at all for this message.
 *
 *   inapp     always, except kinds that are never in the inbox (reminder)
 *   telegram  a Telegram id and the bot not blocked; automatic messages only
 *             while the account has no password (a claimed account is not
 *             messaged by the bot any more)
 *   email     a verified address; automatic: the kind is in messaging.email_kinds
 *             and, for marketing, contact_email is on; explicit: contact_email on
 *             (the unsubscribe is honoured on every announcement)
 *   sms       a verified phone; automatic: the kind is in messaging.sms_kinds and
 *             is never marketing (every text costs money)
 */
export function channelConditions(spec: RouteSpec): Record<NotificationChannel, SQL | null> {
  if (spec.explicit) {
    const on = (c: NotificationChannel) => spec.explicit!.includes(c)
    return {
      inapp: on('inapp') ? sql`true` : null,
      telegram: on('telegram') ? sql`r.telegram_id is not null and r.bot_blocked_at is null` : null,
      sms: on('sms') ? sql`r.phone is not null` : null,
      email: on('email') ? sql`r.email is not null and r.contact_email` : null,
    }
  }
  const marketing = isMarketing(spec.kind, spec.fromBroadcast)
  return {
    inapp: NO_INBOX_KINDS.includes(spec.kind) ? null : sql`true`,
    telegram: sql`r.telegram_id is not null and r.bot_blocked_at is null and r.password_hash is null`,
    email: marketing
      ? sql`r.email is not null and k.email_kinds ? ${spec.kind}::text and r.contact_email`
      : sql`r.email is not null and k.email_kinds ? ${spec.kind}::text`,
    sms: marketing ? null : sql`r.phone is not null and k.sms_kinds ? ${spec.kind}::text`,
  }
}

/** The kind lists as stored ({"v": [...]}), else the defaults: one row, for `from r, k` */
function kindListsSql(): SQL {
  return sql`select
      coalesce((select s.value -> 'v' from ${settings} s where s.key = 'messaging.email_kinds'), ${JSON.stringify(DEFAULT_EMAIL_KINDS)}::jsonb) as email_kinds,
      coalesce((select s.value -> 'v' from ${settings} s where s.key = 'messaging.sms_kinds'), ${JSON.stringify(DEFAULT_SMS_KINDS)}::jsonb) as sms_kinds`
}

/** The users columns routing reads, as `r` */
const RECIPIENT_COLUMNS = sql`id, telegram_id, email, phone, password_hash, bot_blocked_at, contact_email`

type ChannelContent = Record<NotificationChannel, { text: string; title: string | null }>

/** One select per channel in use, unioned: (user_id, channel, telegram_id, destination, text, title) */
function channelRowsSql(spec: RouteSpec, content: ChannelContent): SQL {
  const conds = channelConditions(spec)
  const parts: SQL[] = []
  for (const ch of NOTIFICATION_CHANNELS) {
    const cond = conds[ch]
    if (!cond) continue
    const tg = ch === 'telegram' ? sql`r.telegram_id` : sql`null::bigint`
    const dest = ch === 'email' ? sql`r.email` : ch === 'sms' ? sql`r.phone` : sql`null::text`
    parts.push(
      sql`select r.id as user_id, ${ch}::text as channel, ${tg} as telegram_id, ${dest} as destination,
                 ${content[ch].text}::text as text, ${content[ch].title}::text as title
          from r, k where ${cond}`,
    )
  }
  if (parts.length === 0) {
    return sql`select null::uuid as user_id, null::text as channel, null::bigint as telegram_id, null::text as destination, null::text as text, null::text as title where false`
  }
  return sql.join(parts, sql` union all `)
}

/**
 * Insert of the routed rows. An inapp row is the inbox: stored already 'sent'
 * (its not_before still hides it until then). Rows for a dedupe key a channel
 * already has are skipped (on conflict do nothing).
 */
function insertRowsSql(input: {
  kind: NotificationKind
  buttons: string | null
  link: string | null
  templateKey: string | null
  dedupeKey: string | null
  broadcastId: string | null
  notBefore: string | null
}): SQL {
  return sql`insert into ${notifications}
      (user_id, telegram_id, channel, destination, kind, text, title, link, buttons, template_key, dedupe_key, broadcast_id, not_before, status, sent_at)
    select c.user_id, c.telegram_id, c.channel, c.destination, ${input.kind}::text, c.text, c.title, ${input.link}::text, ${input.buttons}::jsonb,
           ${input.templateKey}::text, ${input.dedupeKey}::text, ${input.broadcastId}::uuid, coalesce(${input.notBefore}::timestamptz, now()),
           case when c.channel = 'inapp' then 'sent' else 'pending' end,
           case when c.channel = 'inapp' then now() else null end
    from c
    -- The only unique rule a new row can hit is (user_id, channel, dedupe_key)
    on conflict do nothing
    returning id`
}

/**
 * Queues one message to one player, one row per channel they can be reached
 * on for this kind (spec 3.3), all resolved from the player's row and the
 * settings in one statement, so a caller never passes an address. Callers
 * pass the Telegram HTML once; each sender renders it for its channel.
 */
export async function enqueue(db: Executor, input: EnqueueInput): Promise<EnqueueResult> {
  const spec: RouteSpec = { kind: input.kind, fromBroadcast: Boolean(input.broadcastId), explicit: null }
  const same = { text: input.text, title: input.title ?? null }
  const result = await db.execute<{ reachable: number; inserted: number }>(sql`
    with r as (
      select ${RECIPIENT_COLUMNS} from ${users} where id = ${input.userId}::uuid
    ), k as (${kindListsSql()}),
    c as (${channelRowsSql(spec, { inapp: same, telegram: same, sms: same, email: same })}),
    added as (${insertRowsSql({
      kind: input.kind,
      buttons: input.buttons ? JSON.stringify(input.buttons) : null,
      link: input.link ?? null,
      templateKey: input.templateKey ?? null,
      dedupeKey: input.dedupeKey ?? null,
      broadcastId: input.broadcastId ?? null,
      notBefore: input.notBefore ? input.notBefore.toISOString() : null,
    })})
    select (select count(*) from c)::int as reachable, (select count(*) from added)::int as inserted`)
  const row = result.rows[0]
  if (!row || row.reachable === 0) return 'unreachable'
  return row.inserted > 0 ? 'queued' : 'duplicate'
}

/**
 * A button that opens the Mini App, optionally at a route (e.g. 'wallet').
 * Null when this server has no PUBLIC_APP_URL: send the message without it.
 */
export function openAppButton(ctx: Pick<AppContext, 'config'>, label = 'Open Raffle Win', path?: string): NotificationButton | null {
  const base = ctx.config.PUBLIC_APP_URL
  if (!base) return null
  const route = path?.replace(/^[#/]+/, '')
  return { text: label, webApp: route ? `${base}#/${route}` : base }
}

/**
 * The bot's sender claims, reclaims and pauses only channel 'telegram' rows:
 * sms and email rows belong to the outbound sender
 * (services/messaging/outbound-loop.ts), inapp rows are stored already sent.
 */
const telegramRows = () => eq(notifications.channel, 'telegram')

/* Broadcasts ----------------------------------------------------------------- */

/** As stored in broadcasts.audience: usernames are resolved to user ids before it is saved. */
export type StoredAudience =
  | { type: 'all' }
  | { type: 'no_phone' }
  | { type: 'inactive'; days: number }
  | { type: 'users'; userIds: string[] }
  /** Joined on Telegram, no password yet (spec 3.6) */
  | { type: 'telegram_unclaimed' }
  /** Holding at least one Raff */
  | { type: 'has_balance' }

export interface BroadcastInput {
  kind: BroadcastKind
  title?: string
  /** Plain text as written; escaped when sent */
  text: string
  openButton: boolean
  audience: StoredAudience
  refType?: string | null
  refId?: string | null
  adminId?: string | null
  /**
   * Announcements: exactly the channels the admin ticked. Left out on a
   * system broadcast (raffle alerts, features), which is routed like any
   * automatic message (spec 3.3); stored then as every channel.
   */
  channels?: NotificationChannel[]
  /** The text message, when 'sms' is ticked */
  smsText?: string | null
  /** The email subject, when 'email' is ticked */
  emailSubject?: string | null
  /** Telegram only: each message carries the player's own account link (spec 8.3.1) */
  claimLink?: boolean
}

/** Creates a broadcast in fanning_out; the scheduler queues its messages within a minute. */
export async function createBroadcast(tx: Writer, input: BroadcastInput): Promise<BroadcastRow> {
  const [row] = await tx
    .insert(broadcasts)
    .values({
      kind: input.kind,
      title: input.title ?? '',
      text: input.text,
      openButton: input.openButton,
      audience: input.audience,
      channels: input.channels ?? [...NOTIFICATION_CHANNELS],
      smsText: input.smsText ?? null,
      emailSubject: input.emailSubject ?? null,
      claimLink: input.claimLink ?? false,
      refType: input.refType ?? null,
      refId: input.refId ?? null,
      createdByAdminId: input.adminId ?? null,
    })
    .returning()
  if (!row) throw new Error('broadcast insert returned no row')
  return row
}

/** The message as Telegram HTML: bold title (when given), a blank line, then the text. */
export function broadcastText(b: { title?: string | null; text: string }): string {
  const title = b.title?.trim()
  return title ? `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(b.text)}` : escapeHtml(b.text)
}

/** The line a claim-link broadcast adds under the text when the admin did not place {claim_link} themselves */
export const CLAIM_LINK_LINE = `Set up your account on the web: ${CLAIM_LINK_PLACEHOLDER}`

/** The Telegram text of a broadcast: with the placeholder (never a real link) when it carries account links */
export function broadcastTelegramText(b: Pick<BroadcastRow, 'title' | 'text' | 'claimLink'>): string {
  const text = broadcastText(b)
  if (!b.claimLink || text.includes(CLAIM_LINK_PLACEHOLDER)) return text
  return `${text}\n\n${CLAIM_LINK_LINE}`
}

/** Announcements go on the channels ticked; every other kind is routed like an automatic message */
function routeOf(b: Pick<BroadcastRow, 'kind' | 'channels'>): RouteSpec {
  const kind = BROADCAST_NOTIFICATION_KIND[b.kind]
  return { kind, fromBroadcast: true, explicit: b.kind === 'announcement' ? (b.channels as NotificationChannel[]) : null }
}

/** What each channel of a broadcast carries */
function broadcastContent(b: BroadcastRow): ChannelContent {
  const html = broadcastText(b)
  const title = b.title.trim() || null
  return {
    inapp: { text: html, title },
    telegram: { text: broadcastTelegramText(b), title },
    // Written for SMS by the admin when ticked; an automatic one is rendered from the text
    sms: { text: b.smsText ? escapeHtml(b.smsText) : html, title: null },
    email: { text: html, title: b.emailSubject?.trim() || title },
  }
}

const BROADCAST_NOTIFICATION_KIND: Record<BroadcastKind, NotificationKind> = {
  announcement: 'announcement',
  feature: 'feature',
  raffle_new: 'raffle_new',
  raffle_cancelled: 'raffle_cancelled',
  raffle_drawn: 'raffle_drawn',
  raffle_soon: 'raffle_soon',
}

/** The part of a broadcast that decides who it reaches */
export type AudienceSource = Pick<BroadcastRow, 'audience' | 'kind' | 'refType' | 'refId' | 'cursorUserId'>

/**
 * Who a broadcast reaches, as SQL over users: active players in the audience.
 * Whether each can be reached on a channel is decided per channel
 * (channelConditions); suspended and banned players never are.
 */
export function audienceWhere(ctx: Pick<AppContext, 'now'>, b: AudienceSource): SQL {
  const audience = b.audience as StoredAudience
  const parts: SQL[] = [eq(users.status, 'active')]
  switch (audience.type) {
    case 'all':
      break
    case 'no_phone':
      parts.push(isNull(users.phone))
      break
    case 'inactive': {
      const cutoff = new Date(ctx.now() - audience.days * 86_400_000)
      parts.push(lt(sql`coalesce(${users.lastSeenAt}, ${users.createdAt})`, cutoff))
      break
    }
    case 'users':
      // One array parameter, however long the list (inArray binds one parameter per id, and
      // Postgres takes at most 65535); an empty list matches nobody
      parts.push(sql`${users.id} = any(${sql.param(audience.userIds)}::uuid[])`)
      break
    case 'telegram_unclaimed':
      parts.push(isNotNull(users.telegramId), isNull(users.passwordHash))
      break
    case 'has_balance':
      parts.push(gt(users.balanceCache, 0))
      break
    default:
      throw new Error(`broadcast: unknown audience ${JSON.stringify(audience)}`)
  }
  // Players can switch new-raffle alerts off (or an admin for them); announcements always go
  if (b.kind === 'raffle_new') parts.push(sql`${featureSql('new_raffle_alerts')} = true`)
  // A raffle's alerts only go to players who may enter it (player tags), as it stands when they go out
  if ((b.kind === 'raffle_new' || b.kind === 'raffle_soon') && b.refType === 'raffle' && b.refId) {
    parts.push(mayEnterSql(sql`${users.id}`, sql`(select r.audience from ${raffles} r where r.id::text = ${b.refId})`, sql`${b.refId}`))
  }
  // Last chance before a draw: players not in it, with new raffle alerts and reminders on (entrants get their own message)
  if (b.kind === 'raffle_soon') {
    parts.push(
      sql`${featureSql('draw_reminders')} = true and ${featureSql('new_raffle_alerts')} = true and ${users.remindersOptOutAt} is null
          and not exists (select 1 from ${entries} e where e.user_id = ${users.id} and e.raffle_id::text = ${b.refId})`,
    )
  }
  // Winners announced: the raffle's own entrants always hear, everyone else as with new raffles
  if (b.kind === 'raffle_drawn') {
    parts.push(
      sql`(${featureSql('new_raffle_alerts')} = true or exists (select 1 from ${entries} e where e.user_id = ${users.id} and e.raffle_id::text = ${b.refId}))`,
    )
  }
  if (b.cursorUserId) parts.push(gt(users.id, b.cursorUserId))
  return and(...parts) as SQL
}

/**
 * How many players each channel of a broadcast would reach now (the admin's
 * preview, spec 3.5). Same audience and channel rules as the fan-out.
 */
export async function countRecipients(
  ctx: Pick<AppContext, 'db' | 'now'>,
  b: Pick<BroadcastRow, 'audience' | 'kind' | 'refType' | 'refId' | 'channels'>,
): Promise<Record<NotificationChannel, number>> {
  const conds = channelConditions(routeOf(b))
  const count = (c: SQL | null) => (c ? sql`count(*) filter (where ${c})::int` : sql`0`)
  const result = await ctx.db.execute<Record<NotificationChannel, number>>(sql`
    with r as (select ${RECIPIENT_COLUMNS} from ${users} where ${audienceWhere(ctx, { ...b, cursorUserId: null })}),
    k as (${kindListsSql()})
    select ${count(conds.inapp)} as inapp, ${count(conds.telegram)} as telegram, ${count(conds.sms)} as sms, ${count(conds.email)} as email
    from r, k`)
  const row = result.rows[0]
  return { inapp: Number(row?.inapp ?? 0), telegram: Number(row?.telegram ?? 0), sms: Number(row?.sms ?? 0), email: Number(row?.email ?? 0) }
}

/**
 * One scheduler pass over broadcasts: queues the next batches of messages for
 * each broadcast still fanning out (oldest first, players in id order after
 * the cursor), moves a broadcast to 'sending' when no players are left, and
 * marks 'done' every sending broadcast with nothing pending any more.
 * At most `maxBatches` batches per broadcast per pass, so one huge audience
 * cannot hold the scheduler for long; the next pass carries on from the cursor.
 * A broadcast that fails is logged and tried again next pass; it never holds
 * up newer broadcasts or the 'done' step.
 */
export async function fanOutOnce(
  ctx: AppContext,
  batch = 1000,
  maxBatches = 10,
): Promise<{ queued: number; finished: number }> {
  const open = await ctx.db
    .select({ id: broadcasts.id })
    .from(broadcasts)
    .where(eq(broadcasts.status, 'fanning_out'))
    .orderBy(asc(broadcasts.createdAt))
  let queued = 0
  for (const { id } of open) {
    try {
      for (let i = 0; i < maxBatches; i++) {
        const step = await fanOutBatch(ctx, id, batch)
        queued += step.queued
        if (step.finished) break
      }
    } catch (error) {
      ctx.log.error({ err: error, broadcastId: id }, 'broadcast fan-out failed; the other broadcasts go on and this one is tried again next pass')
    }
  }

  // Done = fanned out and nothing left to send (sent, failed or skipped)
  const done = await ctx.db
    .update(broadcasts)
    .set({ status: 'done', finishedAt: new Date(ctx.now()) })
    .where(
      and(
        eq(broadcasts.status, 'sending'),
        sql`not exists (select 1 from ${notifications} n
              where n.broadcast_id = ${broadcasts.id} and n.status in ('pending', 'sending'))`,
      ),
    )
    .returning({ id: broadcasts.id })
  return { queued, finished: done.length }
}

/**
 * One batch of one broadcast, in one transaction with the broadcast row
 * locked: the next `batch` audience members after the cursor, one row per
 * channel each can be reached on, in one statement.
 */
async function fanOutBatch(ctx: AppContext, broadcastId: string, batch: number): Promise<{ queued: number; finished: boolean }> {
  return ctx.db.transaction(async (tx) => {
    const [b] = await tx.select().from(broadcasts).where(eq(broadcasts.id, broadcastId)).for('update')
    // Cancelled (or finished by another pass) since the list was read
    if (!b || b.status !== 'fanning_out') return { queued: 0, finished: true }

    const button = b.openButton ? openAppButton(ctx) : null
    const result = await tx.execute<{ people: number; inserted: number; last: string | null }>(sql`
      with r as (
        select ${RECIPIENT_COLUMNS} from ${users} where ${audienceWhere(ctx, b)} order by id limit ${batch}
      ), k as (${kindListsSql()}),
      c as (${channelRowsSql(routeOf(b), broadcastContent(b))}),
      added as (${insertRowsSql({
        kind: BROADCAST_NOTIFICATION_KIND[b.kind],
        buttons: button ? JSON.stringify([[button]]) : null,
        link: null,
        templateKey: null,
        // A player already queued for this broadcast (a pass that died mid-way) is not queued twice
        dedupeKey: `b:${b.id}`,
        broadcastId: b.id,
        notBefore: null,
      })})
      select (select count(*) from r)::int as people, (select count(*) from added)::int as inserted,
             (select id::text from r order by id desc limit 1) as last`)
    const step = result.rows[0]
    if (!step || step.people === 0 || !step.last) {
      await tx.update(broadcasts).set({ status: 'sending' }).where(eq(broadcasts.id, b.id))
      return { queued: 0, finished: true }
    }
    await tx
      .update(broadcasts)
      .set({ cursorUserId: step.last, total: sql`${broadcasts.total} + ${step.inserted}` })
      .where(eq(broadcasts.id, b.id))
    return { queued: step.inserted, finished: false }
  })
}

/* Sending -------------------------------------------------------------------- */

/** A claim older than this belongs to a sender that died mid-send; the row goes back to pending. */
export const STALE_CLAIM_MS = 5 * 60_000
/** Waits after a failed attempt 1, 2, 3, 4; attempt 5 failing ends it */
export const BACKOFF_MINUTES = [1, 5, 30, 30]
export const MAX_ATTEMPTS = 5
/** Telegram allows about 30 messages a second to different chats; stay well under */
const DEFAULT_GAP_MS = 40
/** Kinds a player's "reminders off" switch silences. Announcements, raffles and transfers still go. */
export const OPT_OUT_KINDS: ReadonlySet<NotificationKind> = new Set(['reminder', 'comeback'])
/** The same nudges never arrive in quiet hours, even when a backlog or a 429 pause carries them there */
const QUIET_HOURS_KINDS = OPT_OUT_KINDS
/**
 * Claim order when more is due than one pass takes: a player's own transfer,
 * win or credit first, then reminders and offers, then broadcasts; oldest first within each.
 * A 50,000-player announcement must not hold a transfer back for minutes.
 */
export const KIND_RANK = sql`case ${notifications.kind} when 'transfer' then 0 when 'raffle_won' then 0 when 'credit' then 0 when 'purchase' then 0 when 'comeback' then 1 when 'reminder' then 1 else 2 end`
export function kindRank(kind: NotificationKind): number {
  return kind === 'transfer' || kind === 'raffle_won' || kind === 'credit' || kind === 'purchase' ? 0 : kind === 'comeback' || kind === 'reminder' ? 1 : 2
}

/**
 * Telegram's 429 limits the whole bot, so it pauses every sender process, not
 * only the one that hit it: stored as epoch ms in a row of the settings table
 * (not an admin setting; services/settings.ts never reads this key).
 */
export const OUTBOX_PAUSE_KEY = 'outbox.paused_until'

/** Until when (epoch ms) senders wait after a 429; 0 = not paused. */
export async function outboxPausedUntil(db: Pick<Db, 'select'>): Promise<number> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, OUTBOX_PAUSE_KEY))
  const v = (row?.value as { v?: unknown } | undefined)?.v
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

async function pauseOutbox(db: Pick<Db, 'insert'>, untilMs: number): Promise<void> {
  const value = { v: untilMs }
  await db
    .insert(settings)
    .values({ key: OUTBOX_PAUSE_KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: sql`now()` } })
}

export type SendFailure =
  | { kind: 'rate_limited'; retryAfterSeconds: number; message: string }
  | { kind: 'blocked'; message: string }
  | { kind: 'transient'; message: string }

/**
 * Sorts a send error by what to do about it. Duck-typed on grammY's
 * GrammyError (error_code, description, parameters.retry_after), so a plain
 * object works too; anything else (network, timeouts) is transient.
 */
export function classifySendError(error: unknown): SendFailure {
  const e = error as { error_code?: unknown; description?: unknown; parameters?: { retry_after?: unknown }; message?: unknown }
  const code = typeof e?.error_code === 'number' ? e.error_code : null
  const description =
    typeof e?.description === 'string' ? e.description : typeof e?.message === 'string' ? e.message : String(error)
  const message = (code ? `${code}: ${description}` : description).slice(0, 500)
  if (code === 429) {
    const retry = Number(e.parameters?.retry_after)
    return { kind: 'rate_limited', retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? retry : 5, message }
  }
  if (code === 403 || (code === 400 && /chat not found|user is deactivated|bot was blocked/i.test(description))) {
    return { kind: 'blocked', message }
  }
  return { kind: 'transient', message }
}

export interface SendCounts {
  sent: number
  failed: number
  retried: number
  skipped: number
}

/**
 * One sender pass: takes back stale claims, does nothing while a 429 pause
 * lasts, claims up to `max` due messages (transfers, then reminders and
 * offers, then broadcasts; SKIP LOCKED, so parallel senders never share a
 * row), sends them about `gapMs` apart and records each outcome:
 *   sent                        sent_at, telegram_message_id
 *   429 slow down               every sender pauses for retry_after (OUTBOX_PAUSE_KEY), and this
 *                               row, the rest of the pass and everything else due wait until then;
 *                               not counted as an attempt
 *   403 / chat gone             failed, and the player is marked bot_blocked_at
 *   anything else               pending again after 1, 5, 30, 30 min; failed on the 5th attempt
 *   player blocked / suspended  skipped (and opted out, for reminders and offers)
 *   reminder or offer in        pending again 0-90 min after quiet hours end (Lagos); not an
 *   quiet hours                 attempt, counted as retried
 */
export async function sendPendingOnce(
  ctx: AppContext,
  opts: { max?: number; gapMs?: number } = {},
): Promise<SendCounts> {
  const max = opts.max ?? 25
  const gapMs = opts.gapMs ?? DEFAULT_GAP_MS
  const counts: SendCounts = { sent: 0, failed: 0, retried: 0, skipped: 0 }
  const now = () => new Date(ctx.now())
  // Due by the database clock or the injected one, whichever is later: now() has
  // microseconds, so a row queued this millisecond would otherwise look early
  const dueBy = () => sql`greatest(now(), ${now()})`

  const reclaimed = await ctx.db
    .update(notifications)
    .set({ status: 'pending', lockedAt: null })
    .where(and(telegramRows(), eq(notifications.status, 'sending'), lt(notifications.lockedAt, new Date(ctx.now() - STALE_CLAIM_MS))))
    .returning({ id: notifications.id })
  if (reclaimed.length) ctx.log.warn({ count: reclaimed.length }, 'outbox: took back messages a sender claimed and never finished')

  // A server without a bot token never will send these: say so on each row instead of leaving it pending
  if (!ctx.config.BOT_TOKEN) {
    const dropped = await ctx.db
      .update(notifications)
      .set({ status: 'skipped', error: 'no bot', lockedAt: null })
      .where(and(telegramRows(), eq(notifications.status, 'pending'), lte(notifications.notBefore, dueBy())))
      .returning({ id: notifications.id })
    counts.skipped += dropped.length
    return counts
  }

  const send = ctx.sendTelegram
  if (!send) {
    const [due] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(notifications)
      .where(and(telegramRows(), eq(notifications.status, 'pending'), lte(notifications.notBefore, dueBy())))
    if (due && due.n > 0) ctx.log.warn({ due: due.n }, 'outbox: messages are due but this process cannot send (no bot configured)')
    return counts
  }

  // Telegram asked the bot (in this process or another) to slow down: nothing goes out until then
  if (ctx.now() < (await outboxPausedUntil(ctx.db))) return counts

  const dueIds = ctx.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(telegramRows(), eq(notifications.status, 'pending'), lte(notifications.notBefore, dueBy())))
    .orderBy(KIND_RANK, asc(notifications.notBefore))
    .limit(max)
    .for('update', { skipLocked: true })
  const claimed = await ctx.db
    .update(notifications)
    .set({ status: 'sending', lockedAt: now(), attempts: sql`${notifications.attempts} + 1` })
    .where(inArray(notifications.id, dueIds))
    .returning()
  if (claimed.length === 0) return counts
  claimed.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.notBefore.getTime() - b.notBefore.getTime())

  const userIds = [...new Set(claimed.map((n) => n.userId))]
  const people = await ctx.db
    .select({ id: users.id, status: users.status, botBlockedAt: users.botBlockedAt, remindersOptOutAt: users.remindersOptOutAt })
    .from(users)
    .where(inArray(users.id, userIds))
  const byId = new Map(people.map((p) => [p.id, p]))

  const finish = (id: string, set: Partial<typeof notifications.$inferInsert>) =>
    ctx.db.update(notifications).set({ lockedAt: null, ...set }).where(eq(notifications.id, id))

  // Account links are minted only for a broadcast an admin made as one (claimLink, spec 8.3.1), never because
  // the text happens to hold the placeholder: an ordinary announcement must not hand out links or skip claimed players
  const placeholderFrom = [...new Set(claimed.filter((n) => n.broadcastId && n.text.includes(CLAIM_LINK_PLACEHOLDER)).map((n) => n.broadcastId!))]
  const claimLinkBroadcasts = new Set(
    placeholderFrom.length
      ? (
          await ctx.db
            .select({ id: broadcasts.id })
            .from(broadcasts)
            .where(and(inArray(broadcasts.id, placeholderFrom), eq(broadcasts.claimLink, true)))
        ).map((b) => b.id)
      : [],
  )

  // Read once, and only when a reminder or offer is in the pass
  let quiet: EngagementSettings | null = null

  let sentOne = false
  for (let i = 0; i < claimed.length; i++) {
    const n = claimed[i]!
    const who = byId.get(n.userId)
    // Telegram rows are only queued for players with a Telegram id; one without would be skipped, never sent
    const chatId = n.telegramId
    const skipReason = !who
      ? 'no account'
      : chatId === null
        ? 'no telegram'
      : who.status !== 'active'
        ? 'suspended'
        : who.botBlockedAt
          ? 'blocked'
          : who.remindersOptOutAt && OPT_OUT_KINDS.has(n.kind)
            ? 'opted out'
            : null
    if (skipReason || chatId === null) {
      await finish(n.id, { status: 'skipped', error: skipReason ?? 'no telegram' })
      counts.skipped += 1
      continue
    }

    if (QUIET_HOURS_KINDS.has(n.kind)) {
      quiet ??= await engagementSettings(ctx.db)
      if (inQuietHours(ctx.now(), quiet.quietStartHour, quiet.quietEndHour)) {
        // Queued before quiet hours but held up (a backlog, a 429 pause): it waits for the morning
        await finish(n.id, {
          status: 'pending',
          notBefore: new Date(afterQuietHours(ctx.now(), quiet)),
          attempts: Math.max(n.attempts - 1, 0),
        })
        counts.retried += 1
        continue
      }
    }

    // An account link is minted now, for this send only (spec 8.3.1): the stored text keeps the placeholder
    let text = n.text
    let buttons = n.buttons ?? undefined
    if (n.broadcastId && claimLinkBroadcasts.has(n.broadcastId) && text.includes(CLAIM_LINK_PLACEHOLDER)) {
      const link = await mintClaimLink(ctx, ctx.db, { userId: n.userId, source: 'broadcast', notificationId: n.id })
      if (!link) {
        await finish(n.id, { status: 'skipped', error: ctx.config.PUBLIC_APP_URL ? 'already claimed' : 'no app address' })
        counts.skipped += 1
        continue
      }
      text = text.split(CLAIM_LINK_PLACEHOLDER).join(`<a href="${escapeHtml(link.url)}">${escapeHtml(link.url)}</a>`)
      // The same link as a plain URL button on top (spec 8.3.1): it opens in the browser, where the claim page lives
      buttons = [[{ text: 'Set up my account', url: link.url }], ...(buttons ?? [])]
    }

    if (sentOne && gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs))
    sentOne = true
    try {
      const result = await send(chatId, text, { html: true, buttons })
      await finish(n.id, { status: 'sent', sentAt: now(), telegramMessageId: result?.messageId ?? null, error: null })
      counts.sent += 1
    } catch (error) {
      const failure = classifySendError(error)
      if (failure.kind === 'rate_limited') {
        // Telegram limits the whole bot: this row and the rest of the pass wait, none of it counted as an attempt
        const untilMs = ctx.now() + failure.retryAfterSeconds * 1000
        const notBefore = new Date(untilMs)
        const rest = claimed.slice(i).map((r) => r.id)
        await ctx.db
          .update(notifications)
          .set({ status: 'pending', lockedAt: null, notBefore, attempts: sql`greatest(${notifications.attempts} - 1, 0)`, error: failure.message })
          .where(and(inArray(notifications.id, rest), eq(notifications.status, 'sending')))
        // So do the other senders, and everything else already due
        await pauseOutbox(ctx.db, untilMs)
        await ctx.db
          .update(notifications)
          .set({ notBefore })
          .where(and(telegramRows(), eq(notifications.status, 'pending'), lte(notifications.notBefore, dueBy())))
        counts.retried += rest.length
        ctx.log.warn({ retryAfter: failure.retryAfterSeconds, waiting: rest.length }, 'outbox: Telegram asked the bot to slow down')
        break
      }
      if (failure.kind === 'blocked') {
        await finish(n.id, { status: 'failed', error: failure.message })
        await ctx.db
          .update(users)
          .set({ botBlockedAt: sql`coalesce(${users.botBlockedAt}, ${now()})` })
          .where(eq(users.id, n.userId))
        // Later rows for this player in the same pass are skipped, not sent into the same wall
        byId.set(n.userId, { ...who!, botBlockedAt: now() })
        counts.failed += 1
        continue
      }
      if (n.attempts >= MAX_ATTEMPTS) {
        await finish(n.id, { status: 'failed', error: failure.message })
        counts.failed += 1
        ctx.log.error({ notificationId: n.id, attempts: n.attempts, error: failure.message }, 'outbox: message failed for good')
      } else {
        const waitMin = BACKOFF_MINUTES[Math.min(n.attempts, BACKOFF_MINUTES.length) - 1] ?? 30
        await finish(n.id, { status: 'pending', notBefore: new Date(ctx.now() + waitMin * 60_000), error: failure.message })
        counts.retried += 1
        ctx.log.warn({ notificationId: n.id, attempts: n.attempts, error: failure.message }, 'outbox: send failed, will retry')
      }
    }
  }
  return counts
}
