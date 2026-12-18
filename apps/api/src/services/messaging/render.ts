/**
 * One message, four channels (spec 3.3). The outbox stores every message as
 * Telegram HTML (already escaped, with <b>, <i> and <a href>), because that is
 * what the bot always sent. renderFor turns it into what each channel takes:
 *
 *   telegram  unchanged
 *   sms       plain text plus one link, cut to fit three pages
 *   email     subject, HTML and plain text in one shared template (dark header
 *             with the wordmark, the message, one button, a footer line)
 *   inapp     a title, a plain body (line breaks kept) and an in-app path
 *
 * Buttons: a webApp button becomes an ordinary link (the first one wins, as a
 * channel other than Telegram shows one action); callback buttons only mean
 * something inside the bot and are dropped.
 */
import { SMS_MAX_PAGES, gsmSafe, smsInfo } from '@raffwin/shared/messaging'
import type { NotificationButton } from '../../db/schema'
import { escapeHtml } from '../../lib/html'

export type RenderChannel = 'telegram' | 'sms' | 'email' | 'inapp'

export interface RenderInput {
  /** Plain-text heading (notifications.title); null = taken from a leading bold line, if any */
  title?: string | null
  /** Telegram HTML as stored */
  html: string
  buttons?: NotificationButton[][] | null
  /** An in-app path (/wallet) or a full address; wins over the buttons */
  link?: string | null
}

export interface RenderOptions {
  /** PUBLIC_APP_URL: turns paths into addresses and addresses back into paths */
  appUrl?: string | null
  /** Email only: the one-click unsubscribe address, on marketing messages */
  unsubscribeUrl?: string | null
}

export interface SmsRendering {
  channel: 'sms'
  text: string
  pages: number
}
export interface EmailRendering {
  channel: 'email'
  subject: string
  html: string
  text: string
}
export interface InboxRendering {
  channel: 'inapp'
  title: string
  body: string
  link: string | null
}
export interface TelegramRendering {
  channel: 'telegram'
  html: string
  buttons: NotificationButton[][] | null
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' }

/** Telegram HTML to plain text: links keep their address in brackets, tags go, entities are undone */
export function htmlToPlain(html: string): string {
  return html
    .replace(/<a\s+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const text = label.replace(/<[^>]+>/g, '')
      return text.trim() && text !== href ? `${text} (${href})` : href
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (e) => ENTITIES[e] ?? e)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * The heading and the rest. A stored title wins; otherwise a message that
 * starts with a bold line followed by a blank line (broadcastText and most
 * notices) gives that line as the title.
 */
export function splitTitle(input: Pick<RenderInput, 'title' | 'html'>): { title: string | null; bodyHtml: string } {
  const stored = input.title?.trim()
  const m = /^<b>([^<]{1,200})<\/b>\n\n([\s\S]*)$/.exec(input.html)
  if (m && (!stored || htmlToPlain(m[1]!) === stored)) return { title: stored || htmlToPlain(m[1]!), bodyHtml: m[2]! }
  return { title: stored || null, bodyHtml: input.html }
}

function trimBase(appUrl: string | null | undefined): string | null {
  return appUrl ? appUrl.replace(/\/+$/, '') : null
}

/** A button or link as an in-app path (/raffles/x), or null when it leads off the app */
export function toInAppPath(target: string, appUrl: string | null | undefined): string | null {
  const base = trimBase(appUrl)
  let rest: string
  if (target.startsWith('/')) rest = target
  else if (base && (target === base || target.startsWith(`${base}/`) || target.startsWith(`${base}#`) || target.startsWith(`${base}?`))) rest = target.slice(base.length)
  else return null
  // Old Mini App links: https://app/#/wallet
  rest = rest.replace(/^\/?#\/?/, '/')
  if (!rest.startsWith('/')) rest = `/${rest}`
  return rest
}

/** A path or address as a full address on the app, or the address itself when it is already one */
export function toAbsolute(target: string, appUrl: string | null | undefined): string | null {
  if (/^https?:\/\//i.test(target)) return target
  const base = trimBase(appUrl)
  if (!base) return null
  return `${base}${target.startsWith('/') ? '' : '/'}${target}`
}

/** The one action a non-Telegram channel shows: the link, else the first button that opens the app */
function primaryAction(input: RenderInput): { label: string; target: string } | null {
  if (input.link) return { label: 'Open Raffle Win', target: input.link }
  for (const row of input.buttons ?? []) {
    for (const b of row) {
      if (b.webApp) return { label: b.text, target: b.webApp }
    }
  }
  return null
}

/** Cuts plain text so that text + suffix fits SMS_MAX_PAGES, ending the cut with "..." */
function fitSms(text: string, suffix: string): string {
  const whole = text + suffix
  if (smsInfo(whole).pages <= SMS_MAX_PAGES) return whole
  let lo = 0
  let hi = text.length
  // Binary search on the length of the kept text: pages only grow with length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (smsInfo(`${text.slice(0, mid).trimEnd()}...${suffix}`).pages <= SMS_MAX_PAGES) lo = mid
    else hi = mid - 1
  }
  return `${text.slice(0, lo).trimEnd()}...${suffix}`
}

export function renderSms(input: RenderInput, opts: RenderOptions = {}): SmsRendering {
  const { title, bodyHtml } = splitTitle(input)
  const body = htmlToPlain(bodyHtml)
  // The naira sign and curly quotes would switch the whole text to the dear alphabet
  const plain = gsmSafe(title && !body.startsWith(title) ? `${title}\n${body}` : body)
  const action = primaryAction(input)
  const url = action ? toAbsolute(action.target, opts.appUrl) : null
  const text = fitSms(plain, url ? `\n${url}` : '')
  return { channel: 'sms', text, pages: smsInfo(text).pages }
}

/** Plain text to email HTML paragraphs (already escaped Telegram HTML keeps its tags) */
function bodyToEmailHtml(bodyHtml: string): string {
  return bodyHtml
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px 0;">${p.replace(/\n/g, '<br>')}</p>`)
    .join('')
}

/**
 * The shared email template. Table layout and inline styles, because mail
 * clients ignore style sheets; the dark header carries the wordmark.
 */
export function emailTemplate(parts: {
  heading: string | null
  bodyHtml: string
  button?: { label: string; url: string } | null
  appUrl?: string | null
  unsubscribeUrl?: string | null
}): string {
  const base = trimBase(parts.appUrl)
  const heading = parts.heading
    ? `<h1 style="margin:0 0 16px 0;font-size:20px;line-height:1.3;color:#140c33;">${escapeHtml(parts.heading)}</h1>`
    : ''
  const button = parts.button
    ? `<p style="margin:24px 0 8px 0;"><a href="${escapeHtml(parts.button.url)}" style="display:inline-block;background:#7c3aed;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;">${escapeHtml(parts.button.label)}</a></p>`
    : ''
  const footerLines = [
    base ? `<a href="${escapeHtml(base)}" style="color:#6b6584;">${escapeHtml(base.replace(/^https?:\/\//, ''))}</a>` : 'Raffle Win',
    'You get this because you have a Raffle Win account.',
    parts.unsubscribeUrl ? `<a href="${escapeHtml(parts.unsubscribeUrl)}" style="color:#6b6584;">Stop these emails</a>` : '',
  ].filter(Boolean)
  return [
    '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>',
    '<body style="margin:0;padding:0;background:#f4f2fa;font-family:Arial,Helvetica,sans-serif;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f2fa;padding:24px 12px;"><tr><td align="center">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden;">',
    '<tr><td style="background:#140c33;padding:20px 24px;"><span style="font-size:22px;font-weight:bold;color:#ffffff;letter-spacing:0.5px;">Raffle <span style="color:#facc15;">Win</span></span></td></tr>',
    `<tr><td style="padding:24px;font-size:15px;line-height:1.55;color:#2a2540;">${heading}${parts.bodyHtml}${button}</td></tr>`,
    `<tr><td style="padding:16px 24px 24px 24px;font-size:12px;line-height:1.6;color:#6b6584;border-top:1px solid #ece9f5;">${footerLines.join('<br>')}</td></tr>`,
    '</table></td></tr></table></body></html>',
  ].join('')
}

export function renderEmail(input: RenderInput & { subject?: string | null }, opts: RenderOptions = {}): EmailRendering {
  const { title, bodyHtml } = splitTitle(input)
  const plainBody = htmlToPlain(bodyHtml)
  const subject = (input.subject?.trim() || title || plainBody.split('\n')[0] || 'Raffle Win').slice(0, 150)
  const action = primaryAction(input)
  const url = action ? toAbsolute(action.target, opts.appUrl) : null
  const button = url && action ? { label: action.label, url } : null
  const html = emailTemplate({ heading: title, bodyHtml: bodyToEmailHtml(bodyHtml), button, appUrl: opts.appUrl, unsubscribeUrl: opts.unsubscribeUrl })
  const footer = ['', '--', 'You get this because you have a Raffle Win account.', ...(opts.unsubscribeUrl ? [`Stop these emails: ${opts.unsubscribeUrl}`] : [])]
  const text = [...(title ? [title, ''] : []), plainBody, ...(button ? ['', `${button.label}: ${button.url}`] : []), ...footer].join('\n')
  return { channel: 'email', subject, html, text }
}

export function renderInbox(input: RenderInput, opts: RenderOptions = {}): InboxRendering {
  const { title, bodyHtml } = splitTitle(input)
  const body = htmlToPlain(bodyHtml)
  const action = primaryAction(input)
  const link = action ? toInAppPath(action.target, opts.appUrl) : null
  return { channel: 'inapp', title: title ?? (body.split('\n')[0] ?? '').slice(0, 120), body, link }
}

export function renderFor(channel: 'sms', input: RenderInput, opts?: RenderOptions): SmsRendering
export function renderFor(channel: 'email', input: RenderInput & { subject?: string | null }, opts?: RenderOptions): EmailRendering
export function renderFor(channel: 'inapp', input: RenderInput, opts?: RenderOptions): InboxRendering
export function renderFor(channel: 'telegram', input: RenderInput, opts?: RenderOptions): TelegramRendering
export function renderFor(
  channel: RenderChannel,
  input: RenderInput & { subject?: string | null },
  opts: RenderOptions = {},
): SmsRendering | EmailRendering | InboxRendering | TelegramRendering {
  switch (channel) {
    case 'sms':
      return renderSms(input, opts)
    case 'email':
      return renderEmail(input, opts)
    case 'inapp':
      return renderInbox(input, opts)
    case 'telegram':
      return { channel: 'telegram', html: input.html, buttons: input.buttons ?? null }
  }
}

/** A plain text (an alert, a test message) as email: the same template, the text escaped */
export function plainEmail(subject: string, text: string, opts: RenderOptions & { button?: { label: string; url: string } | null } = {}): EmailRendering {
  const html = emailTemplate({ heading: null, bodyHtml: bodyToEmailHtml(escapeHtml(text)), button: opts.button ?? null, appUrl: opts.appUrl, unsubscribeUrl: opts.unsubscribeUrl })
  const footer = ['', '--', 'You get this because you have a Raffle Win account.']
  return { channel: 'email', subject: subject.slice(0, 150), html, text: [text, ...(opts.button ? ['', `${opts.button.label}: ${opts.button.url}`] : []), ...footer].join('\n') }
}
