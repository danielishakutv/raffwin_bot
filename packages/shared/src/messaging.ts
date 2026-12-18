/**
 * Messaging (docs/WEB-APP-SPEC.md section 3 and 8.3): channels, the player
 * inbox, provider settings (Paystack, Termii, ZeptoMail) and the broadcast
 * preview. Import from '@raffwin/shared/messaging'. Text-message counting is
 * in sms.ts (no zod) and re-exported here.
 */
import { z } from 'zod'
import type { NotificationKind } from './admin-types'
import type { Page } from './types'
import { emailProblem } from './validation'

export * from './sms'

/* Channels ------------------------------------------------------------------------ */

/** How a message reaches a player (notifications.channel) */
export const NOTIFICATION_CHANNELS = ['telegram', 'inapp', 'sms', 'email'] as const
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number]

/** What an admin ticks on the announcement form, in the order the form shows them */
export const BROADCAST_CHANNELS = ['inapp', 'telegram', 'sms', 'email'] as const
export type BroadcastChannel = (typeof BROADCAST_CHANNELS)[number]

export const CHANNEL_LABELS: Record<NotificationChannel, string> = {
  inapp: 'In app',
  telegram: 'Telegram old users',
  sms: 'SMS',
  email: 'Email',
}

/** Channels a one-time code can travel on */
export const CODE_CHANNELS = ['sms', 'email'] as const
export type CodeChannel = (typeof CODE_CHANNELS)[number]

/** Channels of outbound_messages (everything sent outside the player outbox) */
export const OUTBOUND_CHANNELS = ['sms', 'email', 'telegram'] as const
export type OutboundChannel = (typeof OUTBOUND_CHANNELS)[number]

/**
 * outbound_messages.purpose. Free text in the database; these are the values
 * the code writes.
 */
export const OUTBOUND_PURPOSES = [
  /** A player's one-time code (sign-up, reset, claim, contact change) */
  'auth_code',
  /** "You already have an account" in place of a sign-up code */
  'auth_notice',
  /** To the OLD phone or email after a contact change */
  'contact_notice',
  /** An admin's sign-in code */
  'admin_code',
  /** An admin's password reset link */
  'admin_reset',
  /** An admin's own-email change: the code, and the notice to the old address */
  'admin_email',
  /** An admin alert delivered by email or Telegram */
  'admin_alert',
  /** "Send test" on an integration card or the announcement form */
  'test',
  /** An unsubscribe confirmation or any other one-off */
  'other',
] as const
export type OutboundPurpose = (typeof OUTBOUND_PURPOSES)[number]

/** What a provider call can fail with (ProviderError.kind in apps/api/src/lib/channels.ts) */
export const PROVIDER_ERROR_KINDS = ['not_configured', 'rejected', 'unreachable', 'rate_limited', 'bad_destination'] as const
export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number]

/* Which kinds go where (spec 3.3 and 8.3.2) ------------------------------------------- */

/**
 * Default of setting messaging.email_kinds: the kinds that also go by email to
 * a verified address. reminder, comeback and raffle_new are here because a
 * player with no Telegram (everyone who signs up on the web, and every
 * legacy player once they set a password) has email as the only way a nudge
 * reaches them (spec 8.3.2); being marketing, they still go only with
 * contact_email on and carry the unsubscribe link.
 */
export const DEFAULT_EMAIL_KINDS: NotificationKind[] = [
  'raffle_won',
  'purchase',
  'credit',
  'transfer',
  'raffle_cancelled',
  'raffle_soon',
  'raffle_drawn',
  'announcement',
  'reminder',
  'comeback',
  'raffle_new',
]
/** Default of setting messaging.sms_kinds: every text message costs money, so only a win */
export const DEFAULT_SMS_KINDS: NotificationKind[] = ['raffle_won']
/**
 * Marketing: never by SMS, and by email only to players with contact_email on;
 * every such email carries the one-click unsubscribe link. The broadcast form
 * of raffle_soon and raffle_drawn (the row has a broadcast_id) counts as
 * marketing too; the entrant's own reminder does not.
 */
export const MARKETING_KINDS: NotificationKind[] = ['reminder', 'comeback', 'raffle_new', 'feature']
/** Kinds that are marketing only when they come from a broadcast */
export const MARKETING_WHEN_BROADCAST: NotificationKind[] = ['raffle_soon', 'raffle_drawn']
/** Never written to the inbox: a nudge to open the app is noise once the app is open */
export const NO_INBOX_KINDS: NotificationKind[] = ['reminder']

/**
 * The kinds an admin may route by email or text message (Settings >
 * Engagement), in the order shown, with their labels. 'system' is not routed.
 */
export const ROUTABLE_KINDS = [
  'raffle_won',
  'purchase',
  'credit',
  'transfer',
  'referral',
  'raffle_cancelled',
  'raffle_soon',
  'raffle_drawn',
  'raffle_new',
  'reminder',
  'comeback',
  'feature',
  'announcement',
] as const satisfies readonly NotificationKind[]
export type RoutableKind = (typeof ROUTABLE_KINDS)[number]

export const KIND_LABELS: Record<RoutableKind, string> = {
  raffle_won: 'A win',
  purchase: 'Raffs bought',
  credit: 'Raffs credited by support',
  transfer: 'Raffs received from a player',
  referral: 'Referral news',
  raffle_cancelled: 'A raffle cancelled (refund)',
  raffle_soon: 'A draw is close',
  raffle_drawn: 'Winners announced',
  raffle_new: 'A new raffle',
  reminder: 'Reminders to come back',
  comeback: 'Come-back offer',
  feature: 'New features',
  announcement: 'Automatic announcements',
}

/**
 * The list with `kind` in or out, in ROUTABLE_KINDS order so a saved list
 * does not churn; kinds outside ROUTABLE_KINDS already in the list are kept.
 */
export function toggledKinds(list: readonly NotificationKind[], kind: RoutableKind, on: boolean): NotificationKind[] {
  const next = new Set(list)
  if (on) next.add(kind)
  else next.delete(kind)
  const others = list.filter((k) => !(ROUTABLE_KINDS as readonly string[]).includes(k))
  return [...ROUTABLE_KINDS.filter((k) => next.has(k)), ...others]
}

export function isMarketing(kind: NotificationKind, fromBroadcast: boolean): boolean {
  return MARKETING_KINDS.includes(kind) || (fromBroadcast && MARKETING_WHEN_BROADCAST.includes(kind))
}

/** The placeholder a claim-link message keeps in its stored text; the real link exists only in the message Telegram delivers */
export const CLAIM_LINK_PLACEHOLDER = '{claim_link}'

/* Inbox (spec 3.4) --------------------------------------------------------------------- */

export interface InboxItem {
  id: string
  kind: NotificationKind
  title: string
  /** Plain text, line breaks kept */
  body: string
  /** An in-app path such as /wallet, or null */
  link: string | null
  createdAt: string
  readAt: string | null
}

/** GET /v1/inbox?cursor=&limit= */
export type InboxPage = Page<InboxItem> & { unread: number }

/** POST /v1/inbox/read: these ids, or every unread message when ids is left out */
export const inboxReadBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(200).optional() })
export type InboxReadBody = z.infer<typeof inboxReadBody>
/** The answer of POST /v1/inbox/read */
export interface InboxReadResult {
  unread: number
}

/* Providers (spec 3.2, 8.2.3, 8.3.4) ------------------------------------------------------ */

export const INTEGRATION_KEYS = ['paystack', 'termii', 'zeptomail'] as const
export type IntegrationKey = (typeof INTEGRATION_KEYS)[number]

export const INTEGRATION_LABELS: Record<IntegrationKey, string> = {
  paystack: 'Paystack (payments)',
  termii: 'Termii (SMS)',
  zeptomail: 'ZeptoMail (email)',
}

/** The secret each provider has, by name */
export const INTEGRATION_SECRETS = {
  paystack: ['secretKey'],
  termii: ['apiKey'],
  zeptomail: ['token'],
} as const satisfies Record<IntegrationKey, readonly string[]>

export const TERMII_DEFAULTS = { baseUrl: 'https://v3.api.termii.com', senderId: 'N-Alert', channel: 'dnd' } as const
export const TERMII_CHANNELS = ['dnd', 'generic', 'whatsapp'] as const

/** The ZeptoMail data centres; any other host is refused (the token would be sent to it) */
export const ZEPTOMAIL_HOSTS = [
  'api.zeptomail.com',
  'api.zeptomail.eu',
  'api.zeptomail.in',
  'api.zeptomail.com.au',
  'api.zeptomail.jp',
  'api.zeptomail.ca',
  'api.zeptomail.sa',
] as const
export type ZeptoMailHost = (typeof ZEPTOMAIL_HOSTS)[number]
export const ZEPTOMAIL_DEFAULTS = { host: 'api.zeptomail.com', fromName: 'Raffle Win' } as const
/** A pasted Send Mail token may already carry this prefix; it is stored without it and sent with it */
export const ZEPTOMAIL_TOKEN_PREFIX = 'Zoho-enczapikey '

export const PAYSTACK_API_URL = 'https://api.paystack.co'

/**
 * https, and a host that is termii.com or ends in .termii.com, with no user,
 * port or path: the API key is sent there (spec 8.3.4). A plain pattern rather
 * than URL parsing, because this file runs in the browser and the API alike.
 */
const TERMII_BASE_URL_RE = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*termii\.com\/*$/
export function isTermiiBaseUrl(value: string): boolean {
  return TERMII_BASE_URL_RE.test(value.trim().toLowerCase())
}

/** 'live' for sk_live_..., 'test' for sk_test_..., null for anything else */
export function paystackKeyMode(secretKey: string): 'live' | 'test' | null {
  if (secretKey.startsWith('sk_live_')) return 'live'
  if (secretKey.startsWith('sk_test_')) return 'test'
  return null
}

/**
 * Whether a Paystack secret key may be used in an environment (spec 8.2.3):
 * production takes live keys only, staging test keys only, development and
 * test either. Returns the sentence to show, or null when it is allowed.
 */
export function paystackKeyProblem(secretKey: string, env: 'development' | 'test' | 'staging' | 'production'): string | null {
  const mode = paystackKeyMode(secretKey)
  if (!mode) return 'A Paystack secret key starts with sk_live_ or sk_test_.'
  if (env === 'production' && mode !== 'live') return 'The live site needs a live key (it starts with sk_live_).'
  if (env === 'staging' && mode !== 'test') return 'The test site needs a test key (it starts with sk_test_).'
  return null
}

const trimmed = (max: number) => z.string().trim().max(max)
/** A secret in a PUT: a new value, '' = leave what is stored, null = clear it */
const secretField = z.union([z.string().trim().max(500), z.null()]).optional()
const emailField = z
  .string()
  .trim()
  .max(254)
  .superRefine((v, ctx) => {
    const message = emailProblem(v)
    if (message) ctx.addIssue({ code: 'custom', message })
  })
  .transform((v) => v.toLowerCase())

export const paystackConfig = z.object({
  /** pk_live_... or pk_test_...; kept for later use, never needed to take a payment */
  publicKey: trimmed(200).regex(/^(pk_(live|test)_[A-Za-z0-9]+)?$/, 'A Paystack public key starts with pk_live_ or pk_test_').default(''),
})
export const termiiConfig = z.object({
  /** The account's own base URL as its dashboard shows it */
  baseUrl: trimmed(200)
    .default(TERMII_DEFAULTS.baseUrl)
    .refine(isTermiiBaseUrl, 'Use the https address from your Termii dashboard (it ends in termii.com)')
    .transform((v) => v.replace(/\/+$/, '')),
  senderId: trimmed(11)
    .regex(/^[A-Za-z0-9 _-]{3,11}$/, 'A sender ID is 3 to 11 letters or digits')
    .default(TERMII_DEFAULTS.senderId),
  channel: z.enum(TERMII_CHANNELS).default(TERMII_DEFAULTS.channel),
})
export const zeptomailConfig = z.object({
  host: z.enum(ZEPTOMAIL_HOSTS).default(ZEPTOMAIL_DEFAULTS.host),
  /** Must be on a domain verified in ZeptoMail; empty until the admin fills it in */
  fromAddress: z.union([emailField, z.literal('')]).default(''),
  fromName: trimmed(60).min(1).default(ZEPTOMAIL_DEFAULTS.fromName),
  replyTo: z.union([emailField, z.literal('')]).default(''),
})

export type PaystackConfig = z.infer<typeof paystackConfig>
export type TermiiConfig = z.infer<typeof termiiConfig>
export type ZeptoMailConfig = z.infer<typeof zeptomailConfig>

/** The non-secret settings of each provider, with their defaults filled in */
export const INTEGRATION_CONFIG = { paystack: paystackConfig, termii: termiiConfig, zeptomail: zeptomailConfig } as const
export interface IntegrationConfigs {
  paystack: PaystackConfig
  termii: TermiiConfig
  zeptomail: ZeptoMailConfig
}

/**
 * PUT /admin/v1/integrations/:key. Every part is optional: what is left out
 * stays as it is. The config is a partial of the provider's own settings and
 * is checked against INTEGRATION_CONFIG[key] by the server after merging.
 */
export const integrationPutBody = z
  .object({
    config: z.record(z.string().max(40), z.union([z.string().max(300), z.boolean(), z.number()])).optional(),
    secrets: z.record(z.string().max(40), secretField).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => v.config !== undefined || v.secrets !== undefined || v.enabled !== undefined, { message: 'Nothing to save' })
export type IntegrationPutBody = z.infer<typeof integrationPutBody>

/** POST /admin/v1/integrations/:key/test. `to`: a phone for Termii, an email for ZeptoMail; unused for Paystack */
export const integrationTestBody = z.object({ to: z.string().trim().max(254).optional() })
export type IntegrationTestBody = z.infer<typeof integrationTestBody>

export const integrationKeyParam = z.enum(INTEGRATION_KEYS)

/** Not set: no secret stored. Set: stored, never tested. Working / Failing: the last test. */
export type IntegrationStatus = 'not_set' | 'set' | 'working' | 'failing'

/** One provider as GET /admin/v1/integrations shows it. A secret's value is never in any response. */
export interface IntegrationView {
  key: IntegrationKey
  enabled: boolean
  config: Record<string, unknown>
  secrets: Record<string, { set: boolean; hint: string | null }>
  lastTest: { at: string; ok: boolean; message: string } | null
  status: IntegrationStatus
  /** Sends go through it right now: enabled, its secret readable, its settings complete */
  usable: boolean
  /** Why it is not usable, in one sentence; null when it is */
  problem: string | null
  /** Paystack only: which kind of key is stored */
  mode: 'live' | 'test' | null
}

/** GET /admin/v1/integrations */
export interface IntegrationsResponse {
  /** ADMIN_DATA_KEY is missing on the server: nothing can be saved until it is added */
  keyMissing: boolean
  items: IntegrationView[]
  /** The address to add to the payment forwarder's target list; null when the server has no public address */
  paystackWebhookUrl: string | null
}

/** The line under the Paystack webhook address (spec 8.2.12) */
export const PAYSTACK_WEBHOOK_NOTE =
  "Add this address to the payment forwarder's target list. Do not change the webhook URL in the Paystack dashboard: the account is shared and has only one."

/** POST /admin/v1/integrations/:key/test */
export interface IntegrationTestResult {
  ok: boolean
  message: string
}

/* Broadcast preview (spec 3.5) --------------------------------------------------------- */

/** POST /admin/v1/broadcasts/preview (same body as a broadcast) */
export interface BroadcastPreview {
  /** Players each ticked channel would reach; 0 for a channel not ticked */
  recipients: Record<BroadcastChannel, number>
  /** For the SMS text as written: pages per message and units in all (pages x recipients) */
  sms: { pages: number; units: number }
  /** A ticked channel whose provider is not configured, the SMS cost, anything else worth a second look */
  warnings: string[]
}
