/**
 * The player's in-app inbox (spec 3.4): the notifications rows of channel
 * 'inapp', written by enqueue and the broadcast fan-out already 'sent'. A row
 * whose not_before is still ahead (a message held for after quiet hours) is
 * not shown until then. Only read_at ever changes.
 */
import { and, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm'
import type { InboxItem, InboxPage } from '@raffwin/shared/messaging'
import type { AppContext } from '../../context'
import type { Db } from '../../db/client'
import { notifications, type NotificationRow } from '../../db/schema'
import { HttpError } from '../../lib/http-error'
import { renderInbox } from './render'

type Reader = Pick<Db, 'select'>

function visible(userId: string, nowMs: number) {
  return and(eq(notifications.userId, userId), eq(notifications.channel, 'inapp'), lte(notifications.notBefore, new Date(nowMs)))
}

/** The bell's number: unread messages already visible */
export async function unreadInboxCount(db: Reader, userId: string, nowMs: number): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(notifications)
    .where(and(visible(userId, nowMs), isNull(notifications.readAt)))
  return r?.n ?? 0
}

export function toInboxItem(n: NotificationRow, appUrl: string | null | undefined): InboxItem {
  const r = renderInbox({ title: n.title, html: n.text, buttons: n.buttons, link: n.link }, { appUrl })
  return {
    id: n.id,
    kind: n.kind,
    title: r.title,
    body: r.body,
    link: r.link,
    createdAt: n.createdAt.toISOString(),
    readAt: n.readAt?.toISOString() ?? null,
  }
}

/** GET /v1/inbox: newest first, cursor "<iso ms>|<id>" (created_at has microseconds: compared at milliseconds, id breaks ties) */
export async function listInbox(ctx: Pick<AppContext, 'db' | 'now' | 'config'>, userId: string, q: { cursor?: string; limit: number }): Promise<InboxPage> {
  const [iso, id] = (q.cursor ?? '').split('|')
  const before = q.cursor ? { at: new Date(iso ?? ''), id: id ?? '' } : null
  if (before && (Number.isNaN(before.at.getTime()) || !/^[0-9a-f-]{36}$/i.test(before.id))) {
    throw new HttpError('INVALID_INPUT', 'Malformed cursor.')
  }
  const nowMs = ctx.now()
  const at = sql`date_trunc('milliseconds', ${notifications.createdAt})`
  const rows = await ctx.db
    .select()
    .from(notifications)
    .where(
      and(
        visible(userId, nowMs),
        before ? sql`(${at}, ${notifications.id}) < (${before.at.toISOString()}::timestamptz, ${before.id}::uuid)` : undefined,
      ),
    )
    .orderBy(desc(at), desc(notifications.id))
    .limit(q.limit + 1)
  const page = rows.slice(0, q.limit)
  const last = page[page.length - 1]
  return {
    items: page.map((n) => toInboxItem(n, ctx.config.PUBLIC_APP_URL)),
    nextCursor: rows.length > q.limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
    unread: await unreadInboxCount(ctx.db, userId, nowMs),
  }
}

/** POST /v1/inbox/read: these of the caller's messages, or every visible unread one; answers the unread count after */
export async function markInboxRead(ctx: Pick<AppContext, 'db' | 'now'>, userId: string, ids?: string[]): Promise<{ unread: number }> {
  const nowMs = ctx.now()
  await ctx.db
    .update(notifications)
    .set({ readAt: new Date(nowMs) })
    // Another player's id in the list matches nothing: the user filter is part of the update
    .where(and(visible(userId, nowMs), isNull(notifications.readAt), ids ? inArray(notifications.id, ids) : undefined))
  return { unread: await unreadInboxCount(ctx.db, userId, nowMs) }
}
