import type { Logger } from 'pino'
import type { Config } from './config'
import type { Db } from './db/client'
import type { NotificationButton } from './db/schema'
import type { AccessTokens } from './lib/access-token'
import type { SharedCache } from './lib/shared-cache'

/** How a bot message is sent: Telegram HTML or plain text, with inline buttons. */
export interface SendOptions {
  /** parse_mode HTML: the text must already be escaped (lib/html.ts) */
  html?: boolean
  /** Inline keyboard rows */
  buttons?: NotificationButton[][]
  /** No sound on the player's phone */
  silent?: boolean
}

/**
 * Sends a bot message to a private chat. Rejects with Telegram's error
 * (grammY's GrammyError: error_code, description, parameters.retry_after)
 * so callers can tell "blocked the bot" (403) from "slow down" (429).
 */
export type SendTelegram = (chatId: number, text: string, opts?: SendOptions) => Promise<{ messageId: number } | void>

/** The old bot as a channel: the same function as SendTelegram */
export type TelegramSender = SendTelegram

/**
 * Sends one text message (spec 3.1). `to` is E.164 (+234...). Resolves with
 * the provider's message id and the units charged; rejects with a
 * ProviderError (lib/channels.ts) whose kind says what to do next.
 */
export interface SmsSender {
  send(to: string, text: string, opts?: { purpose: string }): Promise<{ providerId: string | null; units: number }>
}

/** One email. `text` and `html` are the same message; `purpose` is what outbound_messages records. */
export interface EmailMessage {
  to: string
  toName?: string
  subject: string
  text: string
  html: string
  purpose: string
}

/** Sends one email (spec 3.1); rejects with a ProviderError like SmsSender */
export interface EmailSender {
  send(msg: EmailMessage): Promise<{ providerId: string | null }>
}

/**
 * Every way the API can reach a person (spec 3.1). Each is optional: a test
 * assigns a fake (lib/channels.ts fakeSms, fakeEmail), the server the real
 * provider client. `telegram` is the same slot as AppContext.sendTelegram
 * (an accessor, see withChannels): setting either sets both.
 */
export interface Channels {
  telegram?: TelegramSender
  sms?: SmsSender
  email?: EmailSender
}

/** Everything a route or service needs, built once in server.ts (or a test). */
export interface AppContext {
  config: Config
  db: Db
  log: Logger
  tokens: AccessTokens
  /** Injectable clock so tests can move time */
  now: () => number
  /**
   * The old bot. Kept as an alias of channels.telegram (spec 3.1): both name
   * one slot. Absent = this process cannot message anyone on Telegram.
   */
  sendTelegram?: SendTelegram
  /** Text message, email and Telegram senders; build with withChannels (lib/channels.ts) */
  channels: Channels
  /** What every player sees alike, held for LIVE_CACHE_MS. Absent = always read the database (tests). */
  cache?: SharedCache
}

/** What every request handler knows about the caller, for logs and security events. */
export interface RequestMeta {
  ipHash: string | null
  userAgent: string | null
  requestId: string
  route: string
}
