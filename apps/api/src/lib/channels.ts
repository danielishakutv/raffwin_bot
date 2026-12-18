/**
 * Channels (spec 3.1): how the API reaches a person outside the app, and how
 * a failure is classified.
 *
 *   ProviderError   what every provider client (Termii, ZeptoMail, Paystack,
 *                   the bot) rejects with. `kind` decides what happens next:
 *                     not_configured   no key, key unreadable, switched off: do not retry
 *                     rejected         the provider refused the request itself: do not retry
 *                     bad_destination  the number or address cannot receive: mark failed, never retry
 *                     rate_limited     slow down: retry later (retryAfterMs when the provider said)
 *                     unreachable      timeout, network, 5xx: retry with back-off
 *                   The message is safe to log and to store: it never carries a key,
 *                   a URL, a header or the request body (spec 8.1.16).
 *   withChannels    puts `channels` on a context, with channels.telegram and
 *                   ctx.sendTelegram as one slot.
 *   fakeSms, fakeEmail, fakeTelegram
 *                   recording fakes for tests: everything "sent" is kept in
 *                   `sent`, failures can be scripted, and codeFor(to) reads back
 *                   the last one-time code a destination was sent.
 */
import { smsInfo, type ProviderErrorKind } from '@raffwin/shared/messaging'
import type { AppContext, Channels, EmailMessage, EmailSender, SendOptions, SendTelegram, SmsSender } from '../context'

export type { ProviderErrorKind }

/** Which outside service failed */
export type ProviderName = 'termii' | 'zeptomail' | 'paystack' | 'telegram'

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind
  readonly provider: ProviderName | null
  /** The provider's HTTP status, when there was an answer */
  readonly status: number | null
  /** rate_limited only: how long the provider asked us to wait */
  readonly retryAfterMs: number | null
  /**
   * unreachable only: the request was sent and the answer was lost (a timeout,
   * a connection cut after sending, a body cut off). The provider may have
   * delivered it, so a resend may be a second paid copy (outbound-loop.ts).
   */
  readonly outcomeUnknown: boolean

  constructor(
    kind: ProviderErrorKind,
    message: string,
    opts: { provider?: ProviderName | null; status?: number | null; retryAfterMs?: number | null; outcomeUnknown?: boolean } = {},
  ) {
    super(message)
    this.name = 'ProviderError'
    this.kind = kind
    this.provider = opts.provider ?? null
    this.status = opts.status ?? null
    this.retryAfterMs = opts.retryAfterMs ?? null
    this.outcomeUnknown = opts.outcomeUnknown ?? false
  }
}

export function isProviderError(error: unknown): error is ProviderError {
  return error instanceof ProviderError
}

/** rate_limited and unreachable are worth another try; the other kinds will fail the same way again */
export function isRetryable(kind: ProviderErrorKind): boolean {
  return kind === 'rate_limited' || kind === 'unreachable'
}

/**
 * Any thrown value as a ProviderError. Something that is not one (a bug in a
 * client, a TypeError) becomes 'unreachable' with only its name, so a stack or
 * a URL inside the message can never reach a log line or a stored row.
 */
export function toProviderError(error: unknown, provider: ProviderName | null = null): ProviderError {
  if (error instanceof ProviderError) return error
  const name = error instanceof Error ? error.name : typeof error
  return new ProviderError('unreachable', `The provider call failed (${name}).`, { provider })
}

/**
 * Adds `channels` to a context. channels.telegram is an accessor over
 * ctx.sendTelegram, so code (and tests) may use either name: existing tests
 * assign ctx.sendTelegram, new code reads ctx.channels.telegram.
 */
export function withChannels(base: Omit<AppContext, 'channels'>, others: Omit<Channels, 'telegram'> = {}): AppContext {
  const ctx = base as AppContext
  const channels: Channels = { ...others }
  Object.defineProperty(channels, 'telegram', {
    enumerable: true,
    configurable: false,
    get: () => ctx.sendTelegram,
    set: (sender: SendTelegram | undefined) => {
      ctx.sendTelegram = sender
    },
  })
  ctx.channels = channels
  return ctx
}

/* Fakes for tests --------------------------------------------------------------------- */

/** The last 6-digit run in a text: the one-time code of a code message */
export function codeIn(text: string): string | null {
  const all = text.match(/(?<!\d)\d{6}(?!\d)/g)
  return all?.[all.length - 1] ?? null
}

type Failure = { kind: ProviderErrorKind; message?: string }

/** Shared failure script: failNext() for the next send, failFor(destination) for every send to it until cleared */
class FailureScript {
  private next: Failure[] = []
  private byDestination = new Map<string, Failure>()

  failNext(kind: ProviderErrorKind, message?: string): void {
    this.next.push({ kind, message })
  }
  failFor(destination: string, kind: ProviderErrorKind, message?: string): void {
    this.byDestination.set(destination, { kind, message })
  }
  clear(): void {
    this.next = []
    this.byDestination.clear()
  }
  take(destination: string, provider: ProviderName): ProviderError | null {
    const f = this.next.shift() ?? this.byDestination.get(destination)
    return f ? new ProviderError(f.kind, f.message ?? `Scripted ${f.kind} failure.`, { provider }) : null
  }
}

export interface SentSms {
  to: string
  text: string
  purpose: string | null
  units: number
  at: number
}

export interface FakeSms extends SmsSender {
  readonly sent: SentSms[]
  /** The next send rejects with this kind (queue several by calling again) */
  failNext(kind: ProviderErrorKind, message?: string): void
  /** Every send to this number rejects with this kind, until clear() */
  failFor(to: string, kind: ProviderErrorKind, message?: string): void
  /** The last message to this number, or null */
  last(to?: string): SentSms | null
  /** The 6-digit code in the last message to this number, or null */
  codeFor(to: string): string | null
  /** Forgets what was sent and every scripted failure */
  clear(): void
}

/** A recording SmsSender. Units are counted like the provider would (smsInfo). */
export function fakeSms(now: () => number = Date.now): FakeSms {
  const sent: SentSms[] = []
  const script = new FailureScript()
  const last = (to?: string) => {
    for (let i = sent.length - 1; i >= 0; i -= 1) {
      const m = sent[i]
      if (m && (to === undefined || m.to === to)) return m
    }
    return null
  }
  return {
    sent,
    async send(to, text, opts) {
      const failure = script.take(to, 'termii')
      if (failure) throw failure
      const units = Math.max(1, smsInfo(text).pages)
      sent.push({ to, text, purpose: opts?.purpose ?? null, units, at: now() })
      return { providerId: `fake-sms-${sent.length}`, units }
    },
    failNext: (kind, message) => script.failNext(kind, message),
    failFor: (to, kind, message) => script.failFor(to, kind, message),
    last,
    codeFor: (to) => {
      const m = last(to)
      return m ? codeIn(m.text) : null
    },
    clear: () => {
      sent.length = 0
      script.clear()
    },
  }
}

export interface SentEmail extends EmailMessage {
  at: number
}

export interface FakeEmail extends EmailSender {
  readonly sent: SentEmail[]
  failNext(kind: ProviderErrorKind, message?: string): void
  failFor(to: string, kind: ProviderErrorKind, message?: string): void
  last(to?: string): SentEmail | null
  /** The 6-digit code in the text of the last email to this address, or null */
  codeFor(to: string): string | null
  clear(): void
}

/** A recording EmailSender. Addresses are compared lower-case. */
export function fakeEmail(now: () => number = Date.now): FakeEmail {
  const sent: SentEmail[] = []
  const script = new FailureScript()
  const last = (to?: string) => {
    const want = to?.toLowerCase()
    for (let i = sent.length - 1; i >= 0; i -= 1) {
      const m = sent[i]
      if (m && (want === undefined || m.to.toLowerCase() === want)) return m
    }
    return null
  }
  return {
    sent,
    async send(msg) {
      const failure = script.take(msg.to.toLowerCase(), 'zeptomail')
      if (failure) throw failure
      sent.push({ ...msg, at: now() })
      return { providerId: `fake-email-${sent.length}` }
    },
    failNext: (kind, message) => script.failNext(kind, message),
    failFor: (to, kind, message) => script.failFor(to.toLowerCase(), kind, message),
    last,
    codeFor: (to) => {
      const m = last(to)
      return m ? codeIn(m.text) : null
    },
    clear: () => {
      sent.length = 0
      script.clear()
    },
  }
}

export interface SentTelegram {
  chatId: number
  text: string
  opts: SendOptions | undefined
  at: number
}

export interface FakeTelegram {
  readonly send: SendTelegram
  readonly sent: SentTelegram[]
  /** The next send rejects with this kind (as a ProviderError) */
  failNext(kind: ProviderErrorKind, message?: string): void
  failFor(chatId: number, kind: ProviderErrorKind, message?: string): void
  last(chatId?: number): SentTelegram | null
  codeFor(chatId: number): string | null
  clear(): void
}

/**
 * A recording Telegram sender, for new tests. (The older outbox tests keep
 * their own fake, which rejects with grammY-shaped errors for classifySendError.)
 */
export function fakeTelegram(now: () => number = Date.now): FakeTelegram {
  const sent: SentTelegram[] = []
  const script = new FailureScript()
  const last = (chatId?: number) => {
    for (let i = sent.length - 1; i >= 0; i -= 1) {
      const m = sent[i]
      if (m && (chatId === undefined || m.chatId === chatId)) return m
    }
    return null
  }
  return {
    sent,
    send: async (chatId, text, opts) => {
      const failure = script.take(String(chatId), 'telegram')
      if (failure) throw failure
      sent.push({ chatId, text, opts, at: now() })
      return { messageId: sent.length }
    },
    failNext: (kind, message) => script.failNext(kind, message),
    failFor: (chatId, kind, message) => script.failFor(String(chatId), kind, message),
    last,
    codeFor: (chatId) => {
      const m = last(chatId)
      return m ? codeIn(m.text) : null
    },
    clear: () => {
      sent.length = 0
      script.clear()
    },
  }
}
