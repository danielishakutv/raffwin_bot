/**
 * Analytics for the admin (owner, 12 Dec): how players behave, where money
 * comes from, and who needs attention. Read-only; every figure is computed
 * from the database on request.
 *
 * "Active on a day" = visited the app (player_days), entered a raffle, topped
 * up (purchase or voucher) or claimed a streak that day. Entries, top-ups and
 * streaks go back to the start, so activity and retention have history from
 * before visit tracking existed; screens, raffle views and the visits heatmap
 * start at `tracking.since`. Days are Lagos days.
 */
import { sql, type SQL } from 'drizzle-orm'
import { ANALYTICS_TZ } from '@raffwin/shared'
import type { AdminAnalytics, AnalyticsDay, AnalyticsPeriod, AnalyticsRaffle, AnalyticsSegment, AnalyticsSegmentPlayer } from '@raffwin/shared/admin-types'
import type { AppContext } from '../context'

const TZ = sql.raw(`'${ANALYTICS_TZ}'`)
const TOP_UP = sql.raw(`('purchase', 'voucher')`)

/** Every (player, Lagos day) with any activity */
const ACT = sql`act as (
  select user_id, day from player_days
  union select user_id, (created_at at time zone ${TZ})::date from entries
  union select user_id, (created_at at time zone ${TZ})::date from ledger where type in ${TOP_UP}
  union select user_id, day from daily_checkins
)`

const SEGMENT_KEYS: AnalyticsSegment['key'][] = ['new', 'regulars', 'at_risk', 'dormant', 'idle_balance', 'never_entered', 'top_spenders']

export async function analytics(ctx: AppContext, days: AnalyticsPeriod): Promise<AdminAnalytics> {
  const rows = async <T>(q: SQL): Promise<T[]> => (await ctx.db.execute(q)).rows as T[]
  const one = async <T>(q: SQL): Promise<T> => {
    const [r] = await rows<T>(q)
    if (!r) throw new Error('analytics query returned no row')
    return r
  }
  const now = sql`${new Date(ctx.now()).toISOString()}::timestamptz`
  const today = sql`((${now}) at time zone ${TZ})::date`
  const from = sql`(${today} - ${days - 1}::int)`
  // The first instant of the period's first Lagos day
  const fromTs = sql`((${from})::timestamp at time zone ${TZ})`
  const dayOf = (col: SQL) => sql`((${col}) at time zone ${TZ})::date`

  const [period, tracking, pulse, daily, funnel, retention, hourRows, raffles, money, engagement, screens, segRows, devices, languages] = await Promise.all([
    one<{ from: string; to: string }>(sql`select ${from}::text as "from", ${today}::text as "to"`),
    one<{ since: string | null }>(sql`select min(at)::text as since from player_events`),

    one<AdminAnalytics['pulse'] & { avgDaily7: number }>(sql`with ${ACT}
      select
        (select count(*)::int from users where signed_up_at is not null) as players,
        (select count(distinct user_id)::int from act where day = ${today}) as "activeToday",
        (select count(distinct user_id)::int from act where day > ${today} - 7) as active7,
        (select count(distinct user_id)::int from act where day > ${today} - 30) as active30,
        (select count(*)::float8 / 7 from (select distinct user_id, day from act where day > ${today} - 7) x) as "avgDaily7",
        (select count(*)::int from users where signed_up_at >= ${fromTs}) as "newInPeriod",
        (select count(distinct user_id)::int from ledger where type in ${TOP_UP} and created_at >= ${fromTs}) as "payersInPeriod",
        (select count(*)::int from (select user_id from ledger where type in ${TOP_UP} group by user_id having min(created_at) >= ${fromTs}) x) as "firstTimePayersInPeriod"`),

    rows<AnalyticsDay>(sql`with ${ACT},
      d as (select generate_series(${from}, ${today}, interval '1 day')::date as day),
      a as (select day, count(distinct user_id)::int as n from act where day >= ${from} group by day),
      s as (select ${dayOf(sql`signed_up_at`)} as day, count(*)::int as n from users where signed_up_at >= ${fromTs} group by 1),
      v as (select day, sum(visits)::int as n from player_days where day >= ${from} group by day),
      e as (select ${dayOf(sql`created_at`)} as day, sum(qty)::int as tickets, count(distinct user_id)::int as entrants, sum(raffs_spent)::int as spent
            from entries where created_at >= ${fromTs} group by 1),
      t as (select ${dayOf(sql`created_at`)} as day, sum(raffs)::int as raffs, count(distinct user_id)::int as payers
            from ledger where type in ${TOP_UP} and created_at >= ${fromTs} group by 1),
      p as (select ${dayOf(sql`paid_at`)} as day, (sum(naira_kobo) / 100)::int as naira from purchases where paid_at >= ${fromTs} group by 1)
      select d.day::text as day, coalesce(a.n, 0) as active, coalesce(s.n, 0) as "newPlayers", coalesce(v.n, 0) as visits,
             coalesce(e.tickets, 0) as tickets, coalesce(e.entrants, 0) as entrants, coalesce(e.spent, 0) as "raffsSpent",
             coalesce(t.raffs, 0) as "topUpRaffs", coalesce(p.naira, 0) as "paystackNaira", coalesce(t.payers, 0) as payers
      from d left join a using (day) left join s using (day) left join v using (day) left join e using (day) left join t using (day) left join p using (day)
      order by d.day`),

    one<Record<string, number>>(sql`with c as (select * from users where created_at >= ${fromTs})
      select count(*)::int as opened,
        count(*) filter (where signed_up_at is not null)::int as signed_up,
        count(*) filter (where phone_verified_at is not null)::int as phone,
        count(*) filter (where exists (select 1 from entries e where e.user_id = c.id))::int as entered,
        count(*) filter (where (select count(distinct raffle_id) from entries e where e.user_id = c.id) >= 2)::int as entered_twice,
        count(*) filter (where exists (select 1 from ledger l where l.user_id = c.id and l.type in ${TOP_UP}))::int as topped_up,
        count(*) filter (where kyc_completed_at is not null)::int as kyc
      from c`),

    rows<{ week: string; size: number; k: number; active: number; complete: boolean }>(sql`with ${ACT},
      c as (select id, ${dayOf(sql`signed_up_at`)} as s from users where signed_up_at is not null and ${dayOf(sql`signed_up_at`)} > ${today} - 56)
      select date_trunc('week', c.s)::date::text as week, count(*)::int as size, k.k,
        count(*) filter (where exists (select 1 from act a where a.user_id = c.id and a.day between c.s + 7 * k.k and c.s + 7 * k.k + 6))::int as active,
        (max(c.s) + 7 * k.k + 6 <= ${today}) as complete
      from c cross join generate_series(1, 6) as k(k)
      group by 1, k.k
      order by 1, k.k`),

    rows<{ src: 'entries' | 'visits'; dow: number; h: number; n: number }>(sql`
      select 'entries' as src, (extract(isodow from created_at at time zone ${TZ})::int - 1) as dow, extract(hour from created_at at time zone ${TZ})::int as h, count(*)::int as n
        from entries where created_at >= ${fromTs} group by 2, 3
      union all
      select 'visits', (extract(isodow from at at time zone ${TZ})::int - 1), extract(hour from at at time zone ${TZ})::int, count(*)::int
        from player_events where kind = 'open' and at >= ${fromTs} group by 2, 3`),

    rows<AnalyticsRaffle>(sql`
      select r.id, r.prize_name as "prizeName", r.status, r.opened_at::text as "openedAt",
        round((extract(epoch from (coalesce(r.drawn_at, r.cancelled_at, least(${now}, r.deadline)) - r.opened_at)) / 3600)::numeric, 1)::float8 as "hoursOpen",
        (select count(distinct user_id)::int from player_events pe where pe.kind = 'raffle_view' and pe.ref_id = r.id) as viewers,
        (select count(distinct user_id)::int from player_events pe where pe.kind = 'enter_open' and pe.ref_id = r.id) as "enterOpens",
        (select count(distinct user_id)::int from entries e where e.raffle_id = r.id) as entrants,
        r.entries_count as tickets, r.entries_target as target,
        (select coalesce(sum(raffs_spent), 0)::int from entries e where e.raffle_id = r.id) as "raffsRaised",
        (select count(*)::int from (select user_id from entries e where e.raffle_id = r.id group by user_id having count(*) > 1) x) as "repeatEntrants"
      from raffles r
      where r.deleted_at is null and r.opened_at is not null
        and (r.status in ('open', 'drawing') or coalesce(r.drawn_at, r.cancelled_at, r.opened_at) >= ${fromTs})
      order by r.opened_at desc
      limit 20`),

    one<AdminAnalytics['money']>(sql`
      select
        coalesce(sum(raffs) filter (where type in ${TOP_UP}), 0)::int as "topUpRaffs",
        coalesce(sum(raffs) filter (where type = 'voucher'), 0)::int as "voucherRaffs",
        (count(*) filter (where type = 'voucher'))::int as "voucherCount",
        coalesce(round(avg(raffs) filter (where type in ${TOP_UP})), 0)::int as "avgTopUpRaffs",
        coalesce(sum(raffs) filter (where type in ('bonus', 'referral') and raffs > 0), 0)::int as "freeRaffs",
        (select coalesce(sum(naira_kobo) / 100, 0)::int from purchases where paid_at >= ${fromTs}) as "paystackNaira",
        (select count(*)::int from purchases where paid_at >= ${fromTs}) as "paystackCount",
        (select coalesce(sum(raffs_spent), 0)::int from entries where created_at >= ${fromTs}) as "spentRaffs",
        (select coalesce(sum(balance_cache), 0)::int from users) as "heldRaffs",
        (select coalesce(sum(balance_cache), 0)::int from users where balance_cache > 0 and (last_seen_at is null or last_seen_at < ${now} - interval '14 days')) as "idleHeldRaffs",
        (select count(*)::int from users where balance_cache > 0 and (last_seen_at is null or last_seen_at < ${now} - interval '14 days')) as "idleHolders"
      from ledger where created_at >= ${fromTs}`),

    one<AdminAnalytics['engagement']>(sql`
      select
        (select count(*)::int from notifications where kind = 'reminder' and status = 'sent' and sent_at >= ${fromTs}) as "remindersSent",
        (select count(*)::int from notifications n where n.kind = 'reminder' and n.status = 'sent' and n.sent_at >= ${fromTs}
           and (exists (select 1 from player_events pe where pe.user_id = n.user_id and pe.kind = 'open' and pe.at > n.sent_at and pe.at <= n.sent_at + interval '24 hours')
             or exists (select 1 from entries e where e.user_id = n.user_id and e.created_at > n.sent_at and e.created_at <= n.sent_at + interval '24 hours'))) as "remindersReturned",
        (select count(*)::int from comeback_offers where offered_at >= ${fromTs}) as "comebackOffered",
        (select count(*)::int from comeback_offers where offered_at >= ${fromTs} and claimed_at is not null) as "comebackClaimed",
        (select count(*)::int from daily_checkins where day >= ${from}) as "streakClaims",
        (select count(distinct user_id)::int from daily_checkins where day >= ${from}) as "streakPlayers",
        (select count(*)::int from player_events where kind = 'whatsapp_click' and at >= ${fromTs}) as "whatsappClicks",
        (select count(distinct user_id)::int from player_events where kind = 'whatsapp_click' and at >= ${fromTs}) as "whatsappPlayers",
        (select count(*)::int from player_events where kind = 'invite_share' and at >= ${fromTs}) as "invitesShared",
        (select count(*)::int from users where referred_by_user_id is not null and referred_at >= ${fromTs} and signed_up_at is not null) as "referralJoins",
        (select count(*)::int from users u where u.referred_by_user_id is not null and u.referred_at >= ${fromTs}
           and exists (select 1 from ledger l where l.user_id = u.id and l.type in ${TOP_UP})) as "referralPayers",
        (select count(*)::int from users where signed_up_at is not null and bot_blocked_at is not null) as "botBlocked",
        (select count(*)::int from users where signed_up_at is not null and reminders_opt_out_at is not null) as "remindersOff"`),

    rows<{ screen: string; views: number; players: number }>(sql`
      select coalesce(source, 'other') as screen, count(*)::int as views, count(distinct user_id)::int as players
      from player_events where kind = 'screen' and at >= ${fromTs}
      group by 1 order by views desc`),

    rows<AnalyticsSegmentPlayer & { seg: AnalyticsSegment['key']; n: number }>(sql`with ${ACT},
      agg as (select user_id, max(day) as last_day, count(distinct day) filter (where day > ${today} - 14) as days14 from act group by user_id),
      spend as (select user_id, sum(raffs_spent)::int as spent from entries group by user_id),
      p as (
        select u.id, u.username, u.balance_cache as balance, coalesce(sp.spent, 0) as spent, agg.last_day, coalesce(agg.days14, 0) as days14,
          u.signed_up_at, sp.user_id is not null as entered
        from users u left join agg on agg.user_id = u.id left join spend sp on sp.user_id = u.id
        where u.signed_up_at is not null
      ),
      tagged as (
        select p.*, seg from p, unnest(array[
          case when p.signed_up_at > ${now} - interval '7 days' then 'new' end,
          case when p.days14 >= 3 then 'regulars' end,
          case when p.entered and p.last_day between ${today} - 30 and ${today} - 8 then 'at_risk' end,
          case when (p.last_day < ${today} - 30::int) or (p.last_day is null and p.signed_up_at < ${now} - interval '30 days') then 'dormant' end,
          case when p.balance >= 50 and (p.last_day is null or p.last_day < ${today} - 7) then 'idle_balance' end,
          case when not p.entered then 'never_entered' end,
          case when p.spent > 0 then 'top_spenders' end
        ]) as seg
        where seg is not null
      ),
      ranked as (select *, count(*) over (partition by seg)::int as n, row_number() over (partition by seg order by spent desc, balance desc) as rn from tagged)
      select seg, n, id, username, balance, spent as "spentRaffs", last_day::text as "lastActive" from ranked where rn <= 20 order by seg, rn`),

    rows<{ platform: string; players: number }>(sql`
      select coalesce(tg_platform, 'unknown') as platform, count(*)::int as players from users where signed_up_at is not null group by 1 order by 2 desc`),
    rows<{ code: string; players: number }>(sql`
      select coalesce(tg_language_code, 'unknown') as code, count(*)::int as players from users where signed_up_at is not null group by 1 order by 2 desc limit 8`),
  ])

  const grid = () => Array.from({ length: 7 }, () => Array<number>(24).fill(0))
  const hours = { entries: grid(), visits: grid() }
  for (const r of hourRows) {
    const row = hours[r.src][r.dow]
    if (row) row[r.h] = r.n
  }

  const cohorts = new Map<string, { week: string; size: number; weeks: (number | null)[] }>()
  for (const r of retention) {
    const c = cohorts.get(r.week) ?? { week: r.week, size: r.size, weeks: [] }
    c.weeks[r.k - 1] = r.complete && r.size ? Math.round((r.active / r.size) * 100) : null
    cohorts.set(r.week, c)
  }

  const segments: AnalyticsSegment[] = SEGMENT_KEYS.map((key) => {
    const mine = segRows.filter((r) => r.seg === key)
    // Every group counts all its players; the list is the 20 biggest spenders in it
    const count = mine[0]?.n ?? 0
    return { key, count, players: mine.map(({ id, username, balance, spentRaffs, lastActive }) => ({ id, username, balance, spentRaffs, lastActive })) }
  })

  const { avgDaily7, ...pulseRest } = pulse
  return {
    period: { days, from: period.from, to: period.to },
    tracking,
    pulse: { ...pulseRest, stickinessPct: pulse.active30 ? Math.round((avgDaily7 / pulse.active30) * 100) : 0 },
    daily,
    funnel: [
      { key: 'opened', label: 'Opened the app', players: funnel.opened ?? 0 },
      { key: 'signed_up', label: 'Signed up', players: funnel.signed_up ?? 0 },
      { key: 'phone', label: 'Shared their phone', players: funnel.phone ?? 0 },
      { key: 'entered', label: 'Entered a raffle', players: funnel.entered ?? 0 },
      { key: 'entered_twice', label: 'Entered 2 or more raffles', players: funnel.entered_twice ?? 0 },
      { key: 'topped_up', label: 'Bought Raffs or used a voucher', players: funnel.topped_up ?? 0 },
      { key: 'kyc', label: 'Completed KYC', players: funnel.kyc ?? 0 },
    ],
    retention: [...cohorts.values()],
    hours,
    raffles,
    money,
    engagement,
    screens,
    segments,
    devices,
    languages,
  }
}
