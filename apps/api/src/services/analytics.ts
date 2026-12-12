/**
 * Analytics, recording side (owner, 12 Dec). Two things are written:
 *
 *   player_days    one row per player per Lagos day: visits, 5-minute stretches
 *                  of use, and how many in-app actions they sent
 *   player_events  'open' when a visit starts (here), and the actions the app
 *                  sends through POST /v1/events (screens, raffle views...)
 *
 * Recording never fails the request it rides on: a failure is logged and the
 * player carries on (analytics are not worth an error screen).
 */
import { sql } from 'drizzle-orm'
import { ANALYTICS_TZ, EVENTS_PER_DAY_CAP, VISIT_GAP_MS, type ClientEvent } from '@raffwin/shared'
import type { AppContext } from '../context'
import { playerEvents } from '../db/schema'

const lagosDay = (at: Date) => sql`(${at.toISOString()}::timestamptz at time zone ${ANALYTICS_TZ})::date`

/**
 * The player is using the app (sign-in, or the 5-minutely activity touch). `previousSeen` is
 * users.last_seen_at before this touch: a gap of 30 minutes or more starts a new visit.
 */
export async function noteUse(ctx: AppContext, userId: string, previousSeen: Date | null): Promise<void> {
  const at = new Date(ctx.now())
  const newVisit = !previousSeen || at.getTime() - previousSeen.getTime() >= VISIT_GAP_MS
  try {
    await ctx.db.execute(sql`
      insert into player_days (user_id, day, visits, pings, first_at, last_at)
      values (${userId}, ${lagosDay(at)}, 1, 1, ${at.toISOString()}, ${at.toISOString()})
      on conflict (user_id, day) do update
        set visits = player_days.visits + ${newVisit ? 1 : 0}, pings = player_days.pings + 1, last_at = excluded.last_at`)
    if (newVisit) await ctx.db.insert(playerEvents).values({ userId, kind: 'open', at })
  } catch (error) {
    ctx.log.error({ err: error, userId }, 'could not record app use for analytics')
  }
}

/**
 * Actions the app sends, timed by the server. Past EVENTS_PER_DAY_CAP a day the rest are
 * dropped (and counted as dropped), so a broken or hostile client cannot flood the table.
 */
export async function recordEvents(ctx: AppContext, userId: string, events: ClientEvent[]): Promise<{ kept: number; dropped: number }> {
  if (!events.length) return { kept: 0, dropped: 0 }
  const at = new Date(ctx.now())
  return ctx.db.transaction(async (tx) => {
    // Claim room for them on today's row; the row lock serialises a player's concurrent batches
    const res = await tx.execute(sql`
      insert into player_days (user_id, day, visits, pings, events, first_at, last_at)
      values (${userId}, ${lagosDay(at)}, 1, 1, 0, ${at.toISOString()}, ${at.toISOString()})
      on conflict (user_id, day) do update set last_at = excluded.last_at
      returning events`)
    const used = Number((res.rows[0] as { events: number } | undefined)?.events ?? 0)
    const room = Math.max(0, EVENTS_PER_DAY_CAP - used)
    const kept = events.slice(0, room)
    if (kept.length) {
      await tx.insert(playerEvents).values(kept.map((e) => ({ userId, kind: e.kind, refId: e.refId ?? null, source: e.source ?? null, at })))
      await tx.execute(sql`update player_days set events = events + ${kept.length} where user_id = ${userId} and day = ${lagosDay(at)}`)
    }
    return { kept: kept.length, dropped: events.length - kept.length }
  })
}
