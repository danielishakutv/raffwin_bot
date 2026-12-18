/**
 * Messages to players: announcements on the channels ticked (in the app,
 * Telegram for old users, SMS, email) with live recipient counts, the outbox
 * of every message sent, and the settings for reminders, come-back offers,
 * streak rewards and transfer caps.
 */
import { useEffect, useRef, useState } from 'react'
import { RefreshCw, Send, X } from 'lucide-react'
import type { AdminBroadcast, AdminNotification, NotificationKind } from '@raffwin/shared/admin-types'
import { broadcastBody, type BroadcastBody } from '@raffwin/shared/admin-schemas'
import { BROADCAST_CHANNELS, CHANNEL_LABELS, NOTIFICATION_CHANNELS, SMS_MAX_CHARS, SMS_MAX_PAGES, gsmSafe, smsInfo, type BroadcastChannel, type BroadcastPreview, type NotificationChannel } from '@raffwin/shared/messaging'
import { errorMessage, isApiError } from '@/api/errors'
import { adminCall, useAdminSession } from '../adminSession'
import { broadcasts as bcApi } from '../api'
import { askConfirm } from '../ask'
import { digits, fmt, problemsOf, useAction, useLoad, usePaged, when } from '../hooks'
import { Badge, Bar, Button, Card, Check, Empty, Err, Field, Loading, Notice, Segmented, Select, TabHeading, TextArea, TextInput } from '../ui'
import { findLostSend, testOutcome, type TestOutcome } from './broadcast-send'
import { EngagementSettings } from './EngagementSettings'
import { NotificationRow } from './PlayerCards'

type Section = 'broadcasts' | 'outbox' | 'engagement'
const SECTION_KEY = 'raffwin_admin_messages_section'

function rememberedSection(): Section {
  try {
    const s = sessionStorage.getItem(SECTION_KEY)
    return s === 'outbox' || s === 'engagement' ? s : 'broadcasts'
  } catch (e) {
    // Storage blocked: start on the composer
    console.warn('[admin] could not read the messages section', e)
    return 'broadcasts'
  }
}

export function MessagesTab({ can }: { can: string[] }) {
  const [section, setSectionState] = useState<Section>(rememberedSection)
  const setSection = (s: Section) => {
    setSectionState(s)
    try {
      sessionStorage.setItem(SECTION_KEY, s)
    } catch (e) {
      console.warn('[admin] could not remember the messages section', e)
    }
  }
  return (
    <>
      <TabHeading title="Messages" sub="What Raffle Win sends to players: in the app, by SMS and email, and on Telegram to players from before the web app." />
      <Segmented<Section>
        className="mb-4"
        value={section}
        onChange={setSection}
        options={[
          { value: 'broadcasts', label: 'Announcements' },
          { value: 'outbox', label: 'Outbox' },
          { value: 'engagement', label: 'Reminders and offers' },
        ]}
      />
      {section === 'broadcasts' && <Broadcasts canSend={can.includes('messages.send')} />}
      {section === 'outbox' && <Outbox />}
      {section === 'engagement' && <EngagementSettings canWrite={can.includes('engagement.write')} />}
    </>
  )
}

/* Announcements ---------------------------------------------------------------- */

type AudienceType = BroadcastBody['audience']['type']

interface Draft {
  title: string
  text: string
  openButton: boolean
  audience: AudienceType
  days: string
  users: string
  channels: BroadcastChannel[]
  smsText: string
  emailSubject: string
  claimLink: boolean
  testPhone: string
  testEmail: string
}
const blank: Draft = {
  title: '',
  text: '',
  openButton: true,
  audience: 'all',
  days: '3',
  users: '',
  channels: ['inapp'],
  smsText: '',
  emailSubject: '',
  claimLink: false,
  testPhone: '',
  testEmail: '',
}

const splitUsers = (raw: string) =>
  raw
    .split(/[\s,;]+/)
    .map((u) => u.trim())
    .filter(Boolean)

function audienceOf(d: Draft): unknown {
  if (d.audience === 'inactive') return { type: 'inactive', days: d.days ? Number(d.days) : NaN }
  if (d.audience === 'users') return { type: 'users', users: splitUsers(d.users) }
  return { type: d.audience }
}

function audienceLabel(d: Draft): string {
  if (d.audience === 'no_phone') return 'every player without a verified phone number'
  if (d.audience === 'inactive') return `every player who has not opened the app for ${d.days || '?'}+ days`
  if (d.audience === 'telegram_unclaimed') return 'everyone who joined on Telegram and has not set a password yet'
  if (d.audience === 'has_balance') return 'every player holding Raffs'
  if (d.audience === 'users') {
    const n = splitUsers(d.users).length
    return `${n} named player${n === 1 ? '' : 's'}`
  }
  return 'every player'
}

const FRIENDLY: Record<string, string> = {
  'audience.days': 'Enter a number of days, 1 to 365',
  'audience.users': 'List at least one player (usernames, phones, emails or ids)',
}

/** Account links go only with Telegram on its own (the link is never put in an SMS, an email or the inbox) */
const onlyTelegram = (channels: readonly BroadcastChannel[]) => channels.length === 1 && channels[0] === 'telegram'

/** The body as the server takes it */
function bodyOf(d: Draft, test: boolean) {
  const sms = d.channels.includes('sms')
  const email = d.channels.includes('email')
  return {
    title: d.title,
    text: d.text,
    openButton: d.openButton,
    audience: audienceOf(d),
    channels: d.channels,
    ...(sms ? { smsText: d.smsText } : {}),
    ...(email ? { emailSubject: d.emailSubject } : {}),
    claimLink: d.claimLink && onlyTelegram(d.channels),
    test,
    ...(test && sms && d.testPhone.trim() ? { testPhone: d.testPhone.trim() } : {}),
    ...(test && email && d.testEmail.trim() ? { testEmail: d.testEmail.trim() } : {}),
  }
}

type PreviewState = { kind: 'idle' } | { kind: 'loading' } | { kind: 'ready'; p: BroadcastPreview } | { kind: 'missing' } | { kind: 'error'; message: string }

/**
 * Live counts per channel from POST /broadcasts/preview, a moment after the
 * form stops changing. Only the audience and channels matter for the counts,
 * so a stand-in text is sent while the message is still being written.
 */
function usePreview(d: Draft, enabled: boolean): PreviewState {
  const [state, setState] = useState<PreviewState>({ kind: 'idle' })
  const seq = useRef(0)
  const probe = JSON.stringify({ audience: audienceOf(d), channels: d.channels, sms: d.channels.includes('sms') ? d.smsText : '', claim: d.claimLink })
  useEffect(() => {
    if (!enabled) return
    const sent: unknown = JSON.parse(probe)
    const base = sent as { audience: unknown; channels: BroadcastChannel[]; sms: string; claim: boolean }
    const parsed = broadcastBody.safeParse({
      text: 'Preview',
      audience: base.audience,
      channels: base.channels,
      smsText: base.channels.includes('sms') ? base.sms || 'Preview' : undefined,
      emailSubject: base.channels.includes('email') ? 'Preview' : undefined,
      claimLink: base.claim && onlyTelegram(base.channels),
    })
    if (!parsed.success) {
      setState({ kind: 'idle' })
      return
    }
    const mine = ++seq.current
    const t = window.setTimeout(() => {
      setState({ kind: 'loading' })
      bcApi.preview(parsed.data).then(
        (p) => mine === seq.current && setState({ kind: 'ready', p }),
        (e: unknown) => {
          if (mine !== seq.current) return
          // 404: this server has no preview route yet; the form still works without counts
          if (isApiError(e, 'NOT_FOUND')) setState({ kind: 'missing' })
          else setState({ kind: 'error', message: errorMessage(e) })
        },
      )
    }, 600)
    return () => window.clearTimeout(t)
  }, [probe, enabled])
  return state
}

function Broadcasts({ canSend }: { canSend: boolean }) {
  const history = useLoad<AdminBroadcast[]>('/broadcasts', 5_000)
  const action = useAction()
  const [d, setD] = useState<Draft>(blank)
  const [problems, setProblems] = useState<Record<string, string>>({})
  const [done, setDoneState] = useState<TestOutcome | null>(null)
  const setDone = (text: string | null) => setDoneState(text === null ? null : { tone: 'success', lines: [text] })
  const me = useAdminSession((s) => s.me?.name ?? null)
  const preview = usePreview(d, canSend)
  const counts = preview.kind === 'ready' ? preview.p.recipients : null
  const sms = smsInfo(d.smsText)
  const smsUnitsNow = counts ? (d.smsText.trim() ? sms.pages * counts.sms : 0) : null

  const parse = (test: boolean) => {
    const parsed = broadcastBody.safeParse(bodyOf(d, test))
    if (!parsed.success) {
      const p = problemsOf(parsed.error.issues)
      for (const k of Object.keys(p)) {
        const friendly = FRIENDLY[k]
        if (friendly) p[k] = friendly
        // One bad entry in the list: name it
        const item = /^audience\.users\.(\d+)$/.exec(k)
        if (item) p['audience.users'] ??= `"${splitUsers(d.users)[Number(item[1])] ?? ''}" is not a player handle`
      }
      setProblems(p)
      return null
    }
    setProblems({})
    return parsed.data
  }

  const toggleChannel = (c: BroadcastChannel, on: boolean) => {
    const channels = BROADCAST_CHANNELS.filter((x) => (x === c ? on : d.channels.includes(x)))
    setD({ ...d, channels, claimLink: onlyTelegram(channels) ? d.claimLink : false })
  }

  const send = async (test: boolean) => {
    setDone(null)
    const body = parse(test)
    if (!body) return
    if (!test) {
      const lines = d.channels.map((c) => {
        const n = counts ? fmt(counts[c]) : 'an unknown number of'
        return c === 'sms' ? `${CHANNEL_LABELS[c]}: ${n} people, ${smsUnitsNow !== null ? fmt(smsUnitsNow) : '?'} SMS units (${sms.pages} per message)` : `${CHANNEL_LABELS[c]}: ${n} people`
      })
      const warn = preview.kind === 'ready' && preview.p.warnings.length ? ` Note: ${preview.p.warnings.join(' ')}` : ''
      const sure = await askConfirm(
        `Send to ${audienceLabel(d)}? ${lines.join('. ')}.${d.claimLink ? ' Each Telegram message carries that person\'s own account link.' : ''}${warn} You can stop what has not gone out yet; delivered messages stay delivered.`,
        'Send now',
      )
      if (!sure) return
    }
    const pressedAt = Date.now()
    let failure: unknown = null
    const b = await action.run(() =>
      adminCall<AdminBroadcast>('POST', '/broadcasts', body).catch((e: unknown) => {
        failure = e
        throw e
      }),
    )
    if (!b) {
      // The answer was lost (timeout, proxy error) after the server may have created it. Look before the
      // admin presses Send again: a second press would send every SMS and email twice.
      if (!test && isApiError(failure, 'SERVER_ERROR')) {
        const list = await adminCall<AdminBroadcast[]>('GET', '/broadcasts').catch((e: unknown) => {
          console.warn('[admin] could not check whether the announcement was created', e)
          return null
        })
        const found = list ? findLostSend(list, body, me, pressedAt) : null
        if (found) {
          action.clearError()
          setDone(`It went through after all: sending to ${found.audienceLabel}. Progress shows below. Do not send it again.`)
          setD(blank)
          history.reload()
        }
      }
      return
    }
    if (test) {
      // The test was sent at once; say what each channel really did (a refused SMS must not read as fine)
      setDoneState(testOutcome(b, d.channels))
    } else {
      setDone(`Sending to ${b.audienceLabel}. Progress shows below.`)
      setD(blank)
    }
    history.reload()
  }

  const cancel = async (b: AdminBroadcast) => {
    if (!(await askConfirm(`Stop "${b.title || b.text.slice(0, 40)}"? Messages not yet sent are dropped; ${fmt(b.sent)} already delivered stay delivered.`, 'Stop sending', true))) return
    const r = await action.run(() => adminCall('POST', `/broadcasts/${b.id}/cancel`).then(() => true))
    if (r) {
      setDone('Stopped. Nothing more goes out for that announcement.')
      history.reload()
    }
  }

  const hasSms = d.channels.includes('sms')
  const hasEmail = d.channels.includes('email')
  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="grid content-start gap-4">
        <Card title="New announcement" subtitle="Goes on the channels you tick, to everyone in the audience who can be reached on each. Plain text; line breaks are kept.">
          {!canSend && <Notice className="mb-3">Your role can read messages but not send them.</Notice>}
          <Err message={action.error} />
          {done && (
            <Notice tone={done.tone} className="mb-3" onClose={() => setDone(null)}>
              {done.lines.map((line) => (
                <span key={line} className="block">
                  {line}
                </span>
              ))}
            </Notice>
          )}
          <div className="grid gap-3">
            <Field group label="Send on" error={problems.channels}>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {BROADCAST_CHANNELS.map((c) => (
                  <Check key={c} checked={d.channels.includes(c)} disabled={!canSend} onChange={(on) => toggleChannel(c, on)}>
                    <span className="font-semibold">{CHANNEL_LABELS[c]}</span>
                    <span className="ml-1.5 text-[12px] text-neutral-500">
                      {counts ? `${fmt(counts[c])} ${counts[c] === 1 ? 'person' : 'people'}` : preview.kind === 'loading' ? 'counting...' : ''}
                    </span>
                  </Check>
                ))}
              </div>
            </Field>
            {preview.kind === 'missing' && <p className="text-[12px] text-neutral-500">This server cannot count recipients yet; the counts appear once it can.</p>}
            {preview.kind === 'error' && <Err message={`Could not count recipients: ${preview.message}`} />}
            {preview.kind === 'ready' && preview.p.warnings.length > 0 && (
              <Notice>
                {preview.p.warnings.map((w) => (
                  <span key={w} className="block">
                    {w}
                  </span>
                ))}
              </Notice>
            )}
            <Field label="Title (optional, shown in bold)" aside={`${d.title.length}/120`} error={problems.title}>
              <TextInput value={d.title} maxLength={120} disabled={!canSend} onChange={(e) => setD({ ...d, title: e.target.value })} />
            </Field>
            <Field label={hasEmail ? 'Message (in the app, on Telegram and in the email)' : 'Message'} aside={`${d.text.length}/3500`} error={problems.text}>
              <TextArea className="min-h-32" value={d.text} maxLength={3500} disabled={!canSend} onChange={(e) => setD({ ...d, text: e.target.value })} />
            </Field>
            {hasEmail && (
              <Field label="Email subject" aside={`${d.emailSubject.length}/150`} error={problems.emailSubject}>
                <TextInput value={d.emailSubject} maxLength={150} disabled={!canSend} onChange={(e) => setD({ ...d, emailSubject: e.target.value })} />
              </Field>
            )}
            {hasSms && (
              <Field
                label="Text message (SMS)"
                aside={`${sms.length}/${sms.encoding === 'gsm7' ? SMS_MAX_CHARS : 201} · ${sms.pages} ${sms.pages === 1 ? 'page' : 'pages'}${smsUnitsNow !== null ? ` · ${fmt(smsUnitsNow)} units` : ''}`}
                error={problems.smsText}
                hint={
                  sms.nonGsm
                    ? `"${sms.nonGsm}" makes every page hold ${sms.perPage} characters instead of 153 to 160. Replace it to send cheaper.`
                    : 'Written for SMS: short and plain. 160 characters is one page; longer texts use 153 per page, at most three pages.'
                }
              >
                <TextArea
                  value={d.smsText}
                  maxLength={SMS_MAX_CHARS}
                  disabled={!canSend}
                  onChange={(e) => setD({ ...d, smsText: e.target.value })}
                  invalid={!!problems.smsText || sms.pages > SMS_MAX_PAGES}
                />
                {d.text.trim() && !d.smsText.trim() && canSend && (
                  <Button size="sm" variant="ghost" className="justify-self-start" onClick={() => setD({ ...d, smsText: gsmSafe(d.text).slice(0, SMS_MAX_CHARS) })}>
                    Start from the message
                  </Button>
                )}
              </Field>
            )}
            <Check checked={d.openButton} disabled={!canSend} onChange={(openButton) => setD({ ...d, openButton })}>
              Add an "Open Raffle Win" button (a link in SMS and email)
            </Check>
            {onlyTelegram(d.channels) && (
              <Check checked={d.claimLink} disabled={!canSend} onChange={(claimLink) => setD({ ...d, claimLink })}>
                Include each person's account link, so they can set a password and move off Telegram
              </Check>
            )}
            {problems.claimLink && <Err message={problems.claimLink} />}
            <Field group label="Who gets it">
              <Segmented<AudienceType>
                size="sm"
                value={d.audience}
                onChange={(audience) => setD({ ...d, audience })}
                options={[
                  { value: 'all', label: 'Everyone' },
                  { value: 'no_phone', label: 'No phone yet' },
                  { value: 'inactive', label: 'Inactive' },
                  { value: 'has_balance', label: 'Holds Raffs' },
                  { value: 'telegram_unclaimed', label: 'Not claimed yet' },
                  { value: 'users', label: 'Specific players' },
                ]}
              />
            </Field>
            {d.audience === 'inactive' && (
              <Field label="Not opened the app for at least (days)" error={problems['audience.days']}>
                <TextInput inputMode="numeric" className="max-w-32" value={d.days} disabled={!canSend} onChange={(e) => setD({ ...d, days: digits(e.target.value).slice(0, 3) })} />
              </Field>
            )}
            {d.audience === 'users' && (
              <Field
                label="Players"
                hint="Usernames (with or without @), phone numbers, emails or player ids, separated by commas, spaces or new lines. Up to 500."
                error={problems['audience.users'] ?? problems.audience}
              >
                <TextArea value={d.users} disabled={!canSend} placeholder="@ada_obi, 08030000000, tunde@example.com" onChange={(e) => setD({ ...d, users: e.target.value })} />
              </Field>
            )}
            <p className="text-[12px] text-neutral-500">
              Suspended players, and anyone who cannot be reached on a channel (no verified phone, no verified email, blocked the Telegram bot), are left out of that channel. Reminder opt-outs do not apply to announcements.
            </p>
            {canSend && (hasSms || hasEmail) && (
              <div className="grid gap-3 rounded-lg border border-dashed border-black/25 p-3 sm:grid-cols-2">
                <p className="text-[12px] text-neutral-600 sm:col-span-2">Where a test goes. Left empty, it goes to the phone or email on your own admin account.</p>
                {hasSms && (
                  <Field label="Test SMS to (optional)" error={problems.testPhone}>
                    <TextInput inputMode="tel" placeholder="0803 000 0000" value={d.testPhone} onChange={(e) => setD({ ...d, testPhone: e.target.value })} />
                  </Field>
                )}
                {hasEmail && (
                  <Field label="Test email to (optional)" error={problems.testEmail}>
                    <TextInput inputMode="email" placeholder="you@example.com" value={d.testEmail} onChange={(e) => setD({ ...d, testEmail: e.target.value })} />
                  </Field>
                )}
              </div>
            )}
            {canSend && (
              <div className="flex flex-wrap gap-2">
                <Button busy={action.busy} onClick={() => void send(true)}>
                  Send test to me
                </Button>
                <Button variant="solid" icon={<Send size={14} />} busy={action.busy} onClick={() => void send(false)}>
                  Send
                </Button>
              </div>
            )}
          </div>
        </Card>
        <Preview d={d} />
      </div>
      <Card
        title="Sent announcements"
        subtitle="Latest 50, live every 5 seconds."
        className="h-max"
        bodyClassName="p-0"
        actions={
          <Button size="sm" icon={<RefreshCw size={14} className={history.busy ? 'animate-spin' : undefined} />} onClick={history.reload}>
            Refresh
          </Button>
        }
      >
        <Err message={history.error} className="mx-4" />
        {!history.data ? (
          <div className="p-4">
            <Loading rows={2} />
          </div>
        ) : history.data.length === 0 ? (
          <p className="p-4 text-[13px] text-neutral-600">Nothing sent yet.</p>
        ) : (
          <ul className="divide-y divide-black/10">
            {history.data.map((b) => (
              <BroadcastRow key={b.id} b={b} canCancel={canSend} busy={action.busy} onCancel={() => void cancel(b)} />
            ))}
          </ul>
        )}
      </Card>
    </div>
  )
}

const KIND_LABEL: Record<AdminBroadcast['kind'], string> = {
  announcement: 'Announcement',
  feature: 'Feature on',
  raffle_new: 'New raffle',
  raffle_cancelled: 'Raffle cancelled',
  raffle_drawn: 'Winners announced',
  raffle_soon: 'Last chance before a draw',
}

const STATUS_LABEL: Record<AdminBroadcast['status'], string> = {
  fanning_out: 'queueing',
  sending: 'sending',
  done: 'done',
  cancelled: 'stopped',
}

function BroadcastRow({ b, canCancel, busy, onCancel }: { b: AdminBroadcast; canCancel: boolean; busy: boolean; onCancel: () => void }) {
  const finished = b.sent + b.failed + b.skipped
  const stopped = b.status === 'cancelled'
  const live = b.status === 'fanning_out' || b.status === 'sending'
  return (
    <li className="admin-in px-4 py-3 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={live ? 'solid' : b.status === 'cancelled' ? 'muted' : 'outline'}>{STATUS_LABEL[b.status]}</Badge>
        <span className="font-semibold">{KIND_LABEL[b.kind]}</span>
        <span className="text-neutral-600">to {b.audienceLabel}</span>
        <span className="ml-auto text-neutral-500">{when(b.createdAt)}</span>
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        {(b.channels ?? []).map((c) => (
          <Badge key={c} tone="muted">
            {CHANNEL_LABELS[c]}
            {b.byChannel?.[c] ? ` ${fmt(b.byChannel[c].sent)}/${fmt(b.byChannel[c].total)}` : ''}
          </Badge>
        ))}
        {b.claimLink && <Badge tone="dashed">with account links</Badge>}
      </div>
      {b.title && <p className="mt-1.5 font-bold [overflow-wrap:anywhere]">{b.title}</p>}
      <p className="mt-0.5 line-clamp-2 whitespace-pre-line text-neutral-700 [overflow-wrap:anywhere]">{b.text}</p>
      <Bar className="mt-2" value={b.total ? finished / b.total : b.status === 'done' ? 1 : 0} />
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-neutral-600">
        <span>
          <b className="text-black">{fmt(b.sent)}</b> sent
        </span>
        {b.failed > 0 && (
          <span>
            <b className="text-black">{fmt(b.failed)}</b> failed
          </span>
        )}
        {b.pending > 0 && <span>{fmt(b.pending)} waiting</span>}
        {b.skipped > 0 && (
          // Never attempted, so not a failure: the broadcast was stopped, or the player blocked the bot or is suspended
          <span title={stopped ? 'Not sent: the announcement was stopped, or the person could not be reached on that channel or is suspended' : 'Not sent: the person could not be reached on that channel or is suspended'}>
            {fmt(b.skipped)} {stopped ? 'not sent (stopped)' : 'skipped (unreachable)'}
          </span>
        )}
        <span>
          of {fmt(b.total)}
          {b.status === 'fanning_out' ? ' so far' : ''}
        </span>
        {b.createdBy && <span>· {b.createdBy}</span>}
        {b.finishedAt && <span>· finished {when(b.finishedAt)}</span>}
        {live && canCancel && (
          <Button size="sm" variant="danger" className="ml-auto" icon={<X size={13} />} disabled={busy} onClick={onCancel}>
            Stop
          </Button>
        )}
      </div>
    </li>
  )
}

/** Roughly how the message looks in a chat or the inbox. */
function Preview({ d }: { d: Draft }) {
  const empty = !d.title.trim() && !d.text.trim()
  return (
    <Card title="Preview" subtitle="Roughly how it looks in the inbox or a Telegram chat.">
      <div className="rounded-xl bg-neutral-100 p-3">
        <div className="max-w-[420px] rounded-2xl rounded-bl-md bg-white px-3.5 py-2.5 text-[14px] leading-snug shadow-[0_1px_1px_rgba(0,0,0,0.12)]">
          {empty ? (
            <p className="text-neutral-400">Your message appears here.</p>
          ) : (
            <>
              {d.title.trim() && <p className="font-bold [overflow-wrap:anywhere]">{d.title.trim()}</p>}
              {d.title.trim() && d.text.trim() && <p className="h-3" aria-hidden />}
              <p className="whitespace-pre-line [overflow-wrap:anywhere]">{d.text.trim()}</p>
            </>
          )}
        </div>
        {d.openButton && (
          <div className="mt-1 max-w-[420px] rounded-xl bg-white/80 py-2 text-center text-[13.5px] font-semibold shadow-[0_1px_1px_rgba(0,0,0,0.12)]">Open Raffle Win</div>
        )}
      </div>
    </Card>
  )
}

/* Outbox ------------------------------------------------------------------------ */

const KINDS: { value: '' | NotificationKind; label: string }[] = [
  { value: '', label: 'Every kind' },
  { value: 'reminder', label: 'Reminders' },
  { value: 'comeback', label: 'Come-back offers' },
  { value: 'announcement', label: 'Announcements' },
  { value: 'feature', label: 'Feature news' },
  { value: 'raffle_new', label: 'New raffles' },
  { value: 'raffle_cancelled', label: 'Cancelled raffles' },
  { value: 'raffle_drawn', label: 'Winners announced' },
  { value: 'raffle_won', label: 'Winner messages' },
  { value: 'raffle_soon', label: 'Draw reminders' },
  { value: 'transfer', label: 'Raffs received' },
  { value: 'credit', label: 'Admin credits' },
  { value: 'purchase', label: 'Purchases' },
  { value: 'referral', label: 'Referral alerts' },
  { value: 'system', label: 'System' },
]
type Status = '' | AdminNotification['status']

function Outbox() {
  const [kind, setKind] = useState<'' | NotificationKind>('')
  const [status, setStatus] = useState<Status>('')
  const [channel, setChannel] = useState<'' | NotificationChannel>('')
  const [round, setRound] = useState(0)
  const query = new URLSearchParams({ ...(kind ? { kind } : {}), ...(status ? { status } : {}), ...(channel ? { channel } : {}) }).toString()
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select className="w-auto min-w-44" value={kind} onChange={(e) => setKind(e.target.value as '' | NotificationKind)} aria-label="Kind">
          {KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </Select>
        <Select className="w-auto min-w-36" value={channel} onChange={(e) => setChannel(e.target.value as '' | NotificationChannel)} aria-label="Channel">
          <option value="">Every channel</option>
          {NOTIFICATION_CHANNELS.map((c) => (
            <option key={c} value={c}>
              {CHANNEL_LABELS[c]}
            </option>
          ))}
        </Select>
        <Segmented<Status>
          size="sm"
          value={status}
          onChange={setStatus}
          options={(['', 'pending', 'sent', 'failed', 'skipped'] as Status[]).map((s) => ({ value: s, label: s ? s[0]?.toUpperCase() + s.slice(1) : 'All' }))}
        />
        <Button size="sm" className="ml-auto" icon={<RefreshCw size={14} />} onClick={() => setRound((r) => r + 1)}>
          Refresh
        </Button>
      </div>
      {/* A new key reloads the list from the top */}
      <OutboxList key={`${query}:${round}`} path={`/notifications${query ? `?${query}` : ''}`} />
    </>
  )
}

function OutboxList({ path }: { path: string }) {
  const page = usePaged<AdminNotification>(path)
  return (
    <>
      <Err message={page.error} />
      {!page.loaded ? (
        <Loading />
      ) : page.items.length === 0 ? (
        <Empty title="No messages match">Nothing in the outbox matches these filters.</Empty>
      ) : (
        <ul className="divide-y divide-black/10 overflow-hidden rounded-xl border border-black/15 bg-white">
          {page.items.map((n) => (
            <NotificationRow key={n.id} n={n} showUser />
          ))}
        </ul>
      )}
      {page.cursor && (
        <Button className="mt-3" busy={page.busy} onClick={page.more}>
          Load older
        </Button>
      )}
    </>
  )
}
