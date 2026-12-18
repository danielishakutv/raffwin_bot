/**
 * Analytics (owner, 12 Dec): how players behave, to guide management.
 * Activity, money, retention and segments go back to launch (they come from
 * entries, top-ups and streaks); visits, screens, raffle views and button taps
 * are counted from the day tracking went live, which the tab says plainly.
 *
 * Charts: one measure each, blue bars on a white surface, numbers always
 * reachable (hover, or the table under each chart). Shades run light to dark
 * blue for more.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { Copy, RefreshCw } from 'lucide-react'
import type { AdminAnalytics, AnalyticsDay, AnalyticsPeriod, AnalyticsSegment } from '@raffwin/shared/admin-types'
import { cn } from '@/components/ui/cn'
import { fmt, naira, useLoad } from '../hooks'
import { Button, Card, Empty, Err, KeyValues, Loading, Notice, SectionTitle, Segmented, Stat, TabHeading } from '../ui'

/* Shared bits ----------------------------------------------------------------- */

const BLUE = '#257de0'
/** Sequential blue, light to dark; the lightest steps mean "a little" */
const RAMP = ['#cce3fd', '#b6d5f8', '#9dc8f7', '#84b9f3', '#6aabf1', '#519ced', '#338ced', '#257de0', '#2370cd', '#1b64be', '#1757ac', '#0f4a96', '#0e3d7e']
const NONE = '#f3f3f3'

/** A cell's shade for value v of max; zero stays grey so "none" never looks like "a few" */
function shade(v: number, max: number): string {
  if (v <= 0 || max <= 0) return NONE
  const i = Math.min(RAMP.length - 1, Math.floor((v / max) * (RAMP.length - 1)))
  return RAMP[i]!
}
/** Dark text on the light steps, white on the dark ones */
const inkOn = (bg: string) => (bg === NONE || RAMP.indexOf(bg) < 6 ? '#191919' : '#ffffff')

const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '–')
const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const dayLabel = (d: string, opts: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' }) =>
  new Date(`${d}T12:00:00`).toLocaleDateString('en-NG', opts)
const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00`

function TableToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" onClick={onToggle} className="text-[12px] font-semibold text-neutral-600 underline underline-offset-2 hover:text-black">
      {open ? 'Hide table' : 'Show as table'}
    </button>
  )
}

function SimpleTable({ head, rows }: { head: ReactNode[]; rows: ReactNode[][] }) {
  return (
    <div className="mt-3 max-h-80 overflow-auto rounded-lg border border-black/10">
      <table className="w-full text-[12.5px]">
        <thead className="sticky top-0 bg-neutral-50 text-left">
          <tr>
            {head.map((h, i) => (
              <th key={i} className={cn('px-2.5 py-1.5 font-bold', i > 0 && 'text-right')}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-black/5">
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j} className={cn('px-2.5 py-1.5', j > 0 && 'text-right tabular-nums')}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Horizontal bars with the number beside each: for ranked lists (screens, devices, funnel) */
function HBars({ rows, max, note }: { rows: { label: ReactNode; value: number; text?: ReactNode }[]; max?: number; note?: ReactNode }) {
  const top = max ?? Math.max(1, ...rows.map((r) => r.value))
  return (
    <div className="grid gap-2">
      {rows.map((r, i) => (
        <div key={i} className="grid grid-cols-[minmax(0,8rem)_1fr_6.5rem] items-center gap-2.5 text-[13px]">
          <span className="truncate text-neutral-700">{r.label}</span>
          <span className="h-3.5 rounded-r-[4px] bg-neutral-100">
            <span className="block h-full rounded-r-[4px]" style={{ width: `${top > 0 ? Math.max(r.value > 0 ? 1.5 : 0, (r.value / top) * 100) : 0}%`, background: BLUE }} />
          </span>
          <span className="text-right font-semibold tabular-nums">{r.text ?? fmt(r.value)}</span>
        </div>
      ))}
      {note && <p className="mt-1 text-[11.5px] text-neutral-500">{note}</p>}
    </div>
  )
}

/* Daily chart ----------------------------------------------------------------- */

type DailyMetric = 'active' | 'newPlayers' | 'visits' | 'tickets' | 'entrants' | 'raffsSpent' | 'topUpRaffs' | 'paystackNaira' | 'payers'
const DAILY: { key: DailyMetric; label: string; title: string; money?: boolean; tracked?: boolean }[] = [
  { key: 'active', label: 'Active', title: 'Active players per day' },
  { key: 'newPlayers', label: 'New', title: 'New players per day' },
  { key: 'visits', label: 'Visits', title: 'Visits per day', tracked: true },
  { key: 'tickets', label: 'Tickets', title: 'Tickets bought per day' },
  { key: 'entrants', label: 'Entrants', title: 'Players who entered per day' },
  { key: 'raffsSpent', label: 'Raffs spent', title: 'Raffs spent on entries per day' },
  { key: 'topUpRaffs', label: 'Top-ups', title: 'Raffs bought or redeemed per day' },
  { key: 'paystackNaira', label: 'Paystack ₦', title: 'Naira paid through Paystack per day', money: true },
  { key: 'payers', label: 'Payers', title: 'Players who topped up per day' },
]

function DailyChart({ days, since }: { days: AnalyticsDay[]; since: string | null }) {
  const [metric, setMetric] = useState<DailyMetric>('active')
  const [hover, setHover] = useState<number | null>(null)
  const [table, setTable] = useState(false)
  const m = DAILY.find((d) => d.key === metric)!
  const show = (v: number) => (m.money ? naira(v) : fmt(v))
  const values = days.map((d) => d[metric])
  const peak = Math.max(0, ...values)
  const max = Math.max(1, peak)
  const total = values.reduce((a, b) => a + b, 0)
  const h = hover !== null ? days[hover] : null
  const dense = days.length > 31

  return (
    <Card
      title={m.title}
      subtitle={
        <>
          Lagos days, oldest on the left. {m.key === 'active' ? 'Active means visited, entered, topped up or claimed a streak.' : null}
          {m.tracked && since ? ` Counted since ${dayLabel(since.slice(0, 10), { day: 'numeric', month: 'short' })}.` : null}
        </>
      }
      actions={<TableToggle open={table} onToggle={() => setTable((t) => !t)} />}
    >
      <Segmented size="sm" value={metric} onChange={setMetric} options={DAILY.map((d) => ({ value: d.key, label: d.label }))} />
      <div className="mt-3 flex items-baseline justify-between gap-2 text-[12.5px]">
        <span className="font-semibold tabular-nums">
          {h ? (
            <>
              {dayLabel(h.day)}: <span className="font-extrabold">{show(h[metric])}</span>
            </>
          ) : (
            <>
              Total <span className="font-extrabold">{show(total)}</span> · busiest day {show(peak)}
            </>
          )}
        </span>
        <span className="text-neutral-500">top of chart {show(peak)}</span>
      </div>
      <div className="relative mt-2 h-40 border-b border-black/20" onMouseLeave={() => setHover(null)}>
        <div className="flex h-full items-end" style={{ gap: dense ? 1 : 2 }}>
          {days.map((d, i) => {
            const v = d[metric]
            return (
              <button
                key={d.day}
                type="button"
                aria-label={`${dayLabel(d.day)}: ${show(v)}`}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onClick={() => setHover(i)}
                className="flex h-full min-w-0 flex-1 items-end focus:outline-none"
              >
                <span
                  className="block w-full rounded-t-[4px] transition-[height] duration-300"
                  style={{ height: `${v > 0 ? Math.max(2, (v / max) * 100) : 0}%`, background: BLUE, opacity: hover === null || hover === i ? 1 : 0.45 }}
                />
              </button>
            )
          })}
        </div>
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-neutral-500">
        <span>{days[0] ? dayLabel(days[0].day, { day: 'numeric', month: 'short' }) : ''}</span>
        <span>{days.at(-1) ? dayLabel(days.at(-1)!.day, { day: 'numeric', month: 'short' }) : ''}</span>
      </div>
      {table && (
        <SimpleTable
          head={['Day', 'Active', 'New', 'Visits', 'Tickets', 'Entrants', 'Spent', 'Top-ups', 'Paystack', 'Payers']}
          rows={[...days].reverse().map((d) => [dayLabel(d.day), fmt(d.active), fmt(d.newPlayers), fmt(d.visits), fmt(d.tickets), fmt(d.entrants), fmt(d.raffsSpent), fmt(d.topUpRaffs), naira(d.paystackNaira), fmt(d.payers)])}
        />
      )}
    </Card>
  )
}

/* Weekday × hour heatmap ------------------------------------------------------- */

function HourMap({ hours, since }: { hours: AdminAnalytics['hours']; since: string | null }) {
  const [src, setSrc] = useState<'entries' | 'visits'>('entries')
  const [hover, setHover] = useState<{ d: number; h: number } | null>(null)
  const grid = hours[src]
  const max = Math.max(0, ...grid.flat())
  const peaks = useMemo(
    () =>
      grid
        .flatMap((row, d) => row.map((n, h) => ({ d, h, n })))
        .filter((c) => c.n > 0)
        .sort((a, b) => b.n - a.n)
        .slice(0, 3),
    [grid],
  )
  const word = src === 'entries' ? 'entries' : 'visits'
  const at = hover ? grid[hover.d]?.[hover.h] ?? 0 : null

  return (
    <Card
      title={`${src === 'entries' ? 'Entries' : 'Visits'} by weekday and hour`}
      subtitle={
        <>
          Lagos time, over the period. Darker means more. Use it to time messages and draws.
          {src === 'visits' && since ? ` Visits counted since ${dayLabel(since.slice(0, 10), { day: 'numeric', month: 'short' })}.` : null}
        </>
      }
      actions={
        <Segmented
          size="sm"
          value={src}
          onChange={setSrc}
          options={[
            { value: 'entries', label: 'Entries' },
            { value: 'visits', label: 'Visits' },
          ]}
        />
      }
    >
      <p className="mb-2 h-5 text-[12.5px] font-semibold tabular-nums">
        {hover ? (
          <>
            {DOW[hover.d]} {hourLabel(hover.h)}–{hourLabel((hover.h + 1) % 24)}: <span className="font-extrabold">{fmt(at ?? 0)}</span> {word}
          </>
        ) : peaks.length ? (
          <>Busiest: {peaks.map((p) => `${DOW[p.d]} ${hourLabel(p.h)} (${fmt(p.n)})`).join(' · ')}</>
        ) : (
          <span className="text-neutral-500">No {word} in this period yet.</span>
        )}
      </p>
      <div className="overflow-x-auto">
        <div className="grid min-w-[560px] grid-cols-[2.25rem_repeat(24,minmax(0,1fr))] gap-[2px]" onMouseLeave={() => setHover(null)}>
          <span />
          {Array.from({ length: 24 }, (_, h) => (
            <span key={h} className="text-center text-[10px] text-neutral-500">
              {h % 3 === 0 ? h : ''}
            </span>
          ))}
          {grid.map((row, d) => (
            <div key={d} className="contents">
              <span className="pr-1 text-[11px] leading-5 text-neutral-600">{DOW[d]}</span>
              {row.map((n, h) => (
                <button
                  key={h}
                  type="button"
                  aria-label={`${DOW[d]} ${hourLabel(h)}: ${n} ${word}`}
                  onMouseEnter={() => setHover({ d, h })}
                  onFocus={() => setHover({ d, h })}
                  onClick={() => setHover({ d, h })}
                  className={cn('h-5 rounded-[3px] focus:outline-none', hover?.d === d && hover.h === h && 'ring-2 ring-black')}
                  style={{ background: shade(n, max) }}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
      <div className="mt-2 flex items-center gap-1.5 text-[11px] text-neutral-500">
        <span>none</span>
        <span className="h-2.5 w-4 rounded-[2px]" style={{ background: NONE }} />
        {[0, 3, 6, 9, 12].map((i) => (
          <span key={i} className="h-2.5 w-4 rounded-[2px]" style={{ background: RAMP[i] }} />
        ))}
        <span>most ({fmt(max)})</span>
      </div>
    </Card>
  )
}

/* Funnel and retention -------------------------------------------------------- */

function Funnel({ steps, days }: { steps: AdminAnalytics['funnel']; days: number }) {
  const first = steps[0]?.players ?? 0
  return (
    <Card title="From first open to paying" subtitle={`Players who first opened the app in the last ${days} days, and how many reached each step. The % is of those who opened.`}>
      {first === 0 ? (
        <Empty title="No new players in this period" />
      ) : (
        <HBars
          max={first}
          rows={steps.map((s, i) => ({
            label: s.label,
            value: s.players,
            text: (
              <>
                {fmt(s.players)} <span className="font-normal text-neutral-500">{i === 0 ? '' : pct(s.players, first)}</span>
              </>
            ),
          }))}
          note="The biggest drop between two steps is where to put effort first."
        />
      )}
    </Card>
  )
}

function Retention({ cohorts }: { cohorts: AdminAnalytics['retention'] }) {
  return (
    <Card title="Do new players come back?" subtitle="Players grouped by the week they joined. Each cell: the share active again 1, 2, 3… weeks later. Blank means that week has not ended yet.">
      {cohorts.length === 0 ? (
        <Empty title="No sign-ups in the last 8 weeks" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[460px] border-separate border-spacing-[2px] text-[12px]">
            <thead>
              <tr className="text-neutral-600">
                <th className="text-left font-semibold">Joined week of</th>
                <th className="text-right font-semibold">Players</th>
                {[1, 2, 3, 4, 5, 6].map((k) => (
                  <th key={k} className="font-semibold">
                    Wk {k}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {cohorts.map((c) => (
                <tr key={c.week}>
                  <td className="whitespace-nowrap pr-2">{dayLabel(c.week, { day: 'numeric', month: 'short' })}</td>
                  <td className="pr-2 text-right tabular-nums">{fmt(c.size)}</td>
                  {c.weeks.map((w, k) => {
                    const bg = w === null ? 'transparent' : shade(w, 100)
                    return (
                      <td key={k} className="h-7 rounded-[3px] text-center font-semibold tabular-nums" style={{ background: bg, color: w === null ? undefined : inkOn(bg) }}>
                        {w === null ? '' : `${w}%`}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

/* Raffles --------------------------------------------------------------------- */

function Raffles({ raffles, since }: { raffles: AdminAnalytics['raffles']; since: string | null }) {
  return (
    <Card
      title="Raffles: who looked, who entered"
      subtitle={`Raffles open in the period, newest first. Viewed and Opened Enter count players${since ? ` since ${dayLabel(since.slice(0, 10), { day: 'numeric', month: 'short' })}` : ''}; many views but few entries suggests the price or prize needs a rethink.`}
      bodyClassName="p-0"
    >
      {raffles.length === 0 ? (
        <div className="p-4">
          <Empty title="No raffles open in this period" />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-[12.5px]">
            <thead className="bg-neutral-50 text-left">
              <tr>
                {['Raffle', 'Viewed', 'Opened Enter', 'Entered', 'Viewed → entered', 'Came back', 'Tickets', 'Sold', 'Raffs', 'Hours open'].map((h, i) => (
                  <th key={h} className={cn('px-3 py-2 font-bold', i > 0 && 'text-right')}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-black/5">
              {raffles.map((r) => (
                <tr key={r.id}>
                  <td className="max-w-[14rem] px-3 py-2">
                    <p className="truncate font-semibold">{r.prizeName}</p>
                    <p className="text-[11px] text-neutral-500">{r.status}</p>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.viewers)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.enterOpens)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.entrants)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.viewers ? pct(Math.min(r.entrants, r.viewers), r.viewers) : '–'}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.repeatEntrants)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {fmt(r.tickets)}/{fmt(r.target)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{pct(r.tickets, r.target)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.raffsRaised)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.hoursOpen === null ? '–' : r.hoursOpen}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

/* Segments -------------------------------------------------------------------- */

const SEGMENTS: Record<AnalyticsSegment['key'], { label: string; what: string; act: string }> = {
  new: { label: 'New', what: 'Joined in the last 7 days.', act: 'Welcome them and show how a raffle works.' },
  regulars: { label: 'Regulars', what: 'Active on 3 or more of the last 14 days.', act: 'Your core: ask for invites, reward loyalty.' },
  at_risk: { label: 'At risk', what: 'Have entered before, but last active 8 to 30 days ago.', act: 'A reminder or a come-back offer now saves them.' },
  dormant: { label: 'Dormant', what: 'Not active for more than 30 days.', act: 'Only a strong new prize brings these back.' },
  idle_balance: { label: 'Idle Raffs', what: 'Hold 50 Raffs or more but not active for over 7 days.', act: 'They have paid already: tell them about a raffle that suits them.' },
  never_entered: { label: 'Never entered', what: 'Signed up but never bought a ticket.', act: 'Something stopped them: a first-entry nudge helps.' },
  top_spenders: { label: 'Spenders', what: 'Everyone who has ever spent Raffs on an entry; the list shows the biggest first.', act: 'Your paying players: look after the top of this list first.' },
}

function Segments({ segments }: { segments: AdminAnalytics['segments'] }) {
  const [key, setKey] = useState<AnalyticsSegment['key']>('at_risk')
  const [copied, setCopied] = useState<string | null>(null)
  const seg = segments.find((s) => s.key === key)
  const info = SEGMENTS[key]
  const names = (seg?.players ?? []).filter((p) => p.username).map((p) => `@${p.username}`)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(names.join(' '))
      setCopied(`Copied ${names.length} username${names.length === 1 ? '' : 's'}.`)
    } catch (e) {
      setCopied(`Could not copy here (${e instanceof Error ? e.message : 'clipboard blocked'}). Select the names below instead.`)
    }
  }

  return (
    <Card title="Player groups" subtitle="Who to talk to, and what to say. A player can be in more than one group. Lists show up to 20, biggest spenders first.">
      <Segmented size="sm" value={key} onChange={(k) => { setKey(k); setCopied(null) }} options={segments.map((s) => ({ value: s.key, label: SEGMENTS[s.key].label, count: s.count }))} />
      <div className="mt-3 rounded-lg bg-neutral-50 p-3 text-[13px] leading-snug">
        <p className="font-semibold">{info.what}</p>
        <p className="text-neutral-600">{info.act}</p>
      </div>
      {copied && (
        <Notice className="mt-3" onClose={() => setCopied(null)}>
          {copied}
        </Notice>
      )}
      {!seg || seg.players.length === 0 ? (
        <div className="mt-3">
          <Empty title="Nobody in this group right now" />
        </div>
      ) : (
        <>
          <div className="mt-3 flex items-center justify-between gap-2">
            <p className="text-[12px] text-neutral-600">
              Showing {seg.players.length} of {fmt(seg.count)}
            </p>
            {names.length > 0 && (
              <Button size="sm" icon={<Copy size={14} />} onClick={() => void copy()}>
                Copy @usernames
              </Button>
            )}
          </div>
          <SimpleTable
            head={['Player', 'Raffs held', 'Spent on entries', 'Last active']}
            rows={seg.players.map((p) => [p.username ? `@${p.username}` : <span className="text-neutral-500">no username</span>, fmt(p.balance), fmt(p.spentRaffs), p.lastActive ? dayLabel(p.lastActive, { day: 'numeric', month: 'short' }) : 'never'])}
          />
        </>
      )}
    </Card>
  )
}

/* The tab --------------------------------------------------------------------- */

const SCREEN_NAMES: Record<string, string> = {
  home: 'Home',
  raffles: 'Raffles',
  wallet: 'Wallet',
  profile: 'Profile',
  history: 'History',
  entries: 'My entries',
  wins: 'My wins',
  referrals: 'Invite friends',
  kyc: 'Verification',
}
const PLATFORMS: Record<string, string> = { android: 'Android', ios: 'iPhone', tdesktop: 'Telegram Desktop', macos: 'Mac', weba: 'Web A', webk: 'Web K', web: 'Web', unknown: 'Unknown' }

export function AnalyticsTab() {
  const [days, setDays] = useState<AnalyticsPeriod>(30)
  const { data: a, error, busy, reload } = useLoad<AdminAnalytics>(`/analytics?days=${days}`)

  return (
    <>
      <TabHeading
        title="Analytics"
        sub="How players use Raffle Win, to guide what you do next. Days are Lagos days."
        aside={
          <div className="flex items-center gap-2">
            <Segmented
              size="sm"
              value={String(days) as '7' | '30' | '90'}
              onChange={(v) => setDays(Number(v) as AnalyticsPeriod)}
              options={[
                { value: '7', label: '7 days' },
                { value: '30', label: '30 days' },
                { value: '90', label: '90 days' },
              ]}
            />
            <Button size="sm" icon={<RefreshCw size={14} className={busy ? 'animate-spin' : undefined} />} onClick={reload}>
              Refresh
            </Button>
          </div>
        }
      />
      <Err message={error} />
      {!a ? <Loading rows={5} /> : <AnalyticsReport a={a} />}
    </>
  )
}

/** The report itself, given the data (also used by the preview harness) */
export function AnalyticsReport({ a }: { a: AdminAnalytics }) {
  const { pulse: p, money: m, engagement: e } = a
  const since = a.tracking.since
  const screensTotal = a.screens.reduce((s, x) => s + x.views, 0)

  return (
    <div className="grid gap-4">
      <Notice>
        {since
          ? `Visits, screens, raffle views and button taps are counted from ${dayLabel(since.slice(0, 10), { day: 'numeric', month: 'short', year: 'numeric' })}. Activity, entries, money and retention go back to launch.`
          : 'Visits, screens, raffle views and button taps start counting as players open the app after this update. Activity, entries, money and retention already go back to launch.'}
      </Notice>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Stat label="Active today" value={fmt(p.activeToday)} sub={`${fmt(p.active7)} in 7 days · ${fmt(p.active30)} in 30 days`} />
        <Stat label="Stickiness" value={`${p.stickinessPct}%`} sub="Of last month's players, the share here on an average day (last 7 days). 20%+ is healthy." />
        <Stat label={`New in ${a.period.days} days`} value={fmt(p.newInPeriod)} sub={`${fmt(p.players)} players in all`} />
        <Stat label={`Paid in ${a.period.days} days`} value={fmt(p.payersInPeriod)} sub={`${fmt(p.firstTimePayersInPeriod)} paid for the first time`} />
      </div>

      <DailyChart days={a.daily} since={since} />

      <div className="grid gap-4 lg:grid-cols-2">
        <Funnel steps={a.funnel} days={a.period.days} />
        <Retention cohorts={a.retention} />
      </div>

      <HourMap hours={a.hours} since={since} />

      <Raffles raffles={a.raffles} since={since} />

      <SectionTitle>Money and engagement, last {a.period.days} days</SectionTitle>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Money in and out">
          <KeyValues
            rows={[
              ['Paid through Paystack', `${naira(m.paystackNaira)} · ${fmt(m.paystackCount)} payment${m.paystackCount === 1 ? '' : 's'}`, 'strong'],
              ['Raffs bought or redeemed', fmt(m.topUpRaffs)],
              ['From vouchers', `${fmt(m.voucherRaffs)} Raffs · ${fmt(m.voucherCount)} code${m.voucherCount === 1 ? '' : 's'}`],
              ['Average top-up', `${fmt(m.avgTopUpRaffs)} Raffs`],
              ['Raffs spent on entries', fmt(m.spentRaffs)],
              ['Raffs given free (bonuses, streaks, offers, referrals)', fmt(m.freeRaffs)],
              ['Raffs players hold now', fmt(m.heldRaffs)],
              ['…held by players away 14+ days', `${fmt(m.idleHeldRaffs)} · ${fmt(m.idleHolders)} player${m.idleHolders === 1 ? '' : 's'}`],
            ]}
          />
        </Card>
        <Card title="What brings players back">
          <KeyValues
            rows={[
              ['Reminders sent', fmt(e.remindersSent)],
              ['…came back within 24 h', `${fmt(e.remindersReturned)} (${pct(e.remindersReturned, e.remindersSent)})`],
              ['Come-back offers claimed', `${fmt(e.comebackClaimed)} of ${fmt(e.comebackOffered)} (${pct(e.comebackClaimed, e.comebackOffered)})`],
              ['Streak claims', `${fmt(e.streakClaims)} by ${fmt(e.streakPlayers)} player${e.streakPlayers === 1 ? '' : 's'}`],
              ['WhatsApp channel taps', `${fmt(e.whatsappClicks)} by ${fmt(e.whatsappPlayers)} player${e.whatsappPlayers === 1 ? '' : 's'}`],
              ['Invite link shared', fmt(e.invitesShared)],
              ['Friends who joined by invite', `${fmt(e.referralJoins)} · ${fmt(e.referralPayers)} of them paid`],
              ['Blocked the Telegram bot (now)', fmt(e.botBlocked)],
              ['Turned reminders off (now)', fmt(e.remindersOff)],
            ]}
          />
        </Card>
      </div>

      <Segments segments={a.segments} />

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Screens opened" subtitle={`Views in the period; players in brackets. ${fmt(screensTotal)} views in all.`}>
          {a.screens.length === 0 ? (
            <Empty title="No screen views counted yet" />
          ) : (
            <HBars rows={a.screens.map((s) => ({ label: SCREEN_NAMES[s.screen] ?? s.screen, value: s.views, text: <>{fmt(s.views)} <span className="font-normal text-neutral-500">({fmt(s.players)})</span></> }))} />
          )}
        </Card>
        <Card title="Devices" subtitle="Where players opened the old Telegram app, all players.">
          {a.devices.length === 0 ? <Empty title="No players yet" /> : <HBars rows={a.devices.map((d) => ({ label: PLATFORMS[d.platform] ?? d.platform, value: d.players }))} />}
        </Card>
        <Card title="Telegram language" subtitle="Top 8, all players. Tells you which languages to write in.">
          {a.languages.length === 0 ? <Empty title="No players yet" /> : <HBars rows={a.languages.map((l) => ({ label: l.code, value: l.players }))} />}
        </Card>
      </div>
    </div>
  )
}
