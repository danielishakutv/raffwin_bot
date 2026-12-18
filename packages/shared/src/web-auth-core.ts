/**
 * Accounts and sessions on the web (docs/WEB-APP-SPEC.md section 1 and 8.1):
 * the constants the client and the server must agree on, and every shape the
 * player auth routes return. No zod here: exported from the package root as
 * well as from '@raffwin/shared/web-auth', so the sign-in screen and the
 * session code can use it without pulling zod into the first paint.
 *
 * Times in these shapes are epoch milliseconds, like the access token expiry
 * always was, unless the field says ISO.
 */
import type { Raffle } from './types'

/* Constants the client and the server must agree on ---------------------------- */

/** The httpOnly cookie that carries the refresh token. Never read or written by scripts. */
export const REFRESH_COOKIE = 'rw_rt'
/** Refresh and logout need this header (value CSRF_HEADER_VALUE): a cross-site form cannot set it */
export const CSRF_HEADER = 'X-Raffwin'
export const CSRF_HEADER_VALUE = '1'
/** localStorage flag: "a refresh is worth trying". Holds nothing secret. */
export const SIGNED_IN_FLAG = 'raffwin.signed_in'
/** localStorage key for the referral code a visitor arrived with (/r/<code>), kept 30 days */
export const REFERRAL_STORAGE_KEY = 'raffwin.ref'
export const REFERRAL_KEEP_DAYS = 30

export const CODE_LENGTH = 6
/** A code works for this long */
export const CODE_TTL_MINUTES = 10
/** Wrong tries that end a challenge */
export const CODE_MAX_ATTEMPTS = 5
/** Seconds before "Send again" works */
export const CODE_RESEND_SECONDS = 60
/** Messages per challenge, the first included */
export const CODE_MAX_SENDS = 3
/** An account link from the old bot works for this many days */
export const CLAIM_LINK_DAYS = 14

/** What every wrong or stale code is answered with (code CODE_INVALID) */
export const CODE_INVALID_MESSAGE = 'That code is not right or has expired.'
/** What every refused sign-in is answered with (code LOGIN_FAILED) */
export const LOGIN_FAILED_MESSAGE = 'Those details are not right.'

/** Sign-in lock (spec 8.1.5): failures per identifier, per IP hash and from everywhere */
export const LOGIN_LOCK = { perIpFailures: 5, perIpWindowMinutes: 15, allFailures: 20, allWindowMinutes: 60, lockMinutes: 15 } as const

/** What a locked identifier is answered with, whatever the password (code LOGIN_FAILED) */
export function loginLockedMessage(minutes: number): string {
  const n = Math.max(1, Math.ceil(minutes))
  return `${LOGIN_FAILED_MESSAGE} Try again in ${n} minute${n === 1 ? '' : 's'}, or reset your password.`
}

/** Fixed sentences the API answers with and the app may show as they are */
export const AUTH_MESSAGES = {
  /** 409 NOT_READY from a sign-up, reset or contact start route when SMS is not configured */
  phoneUnavailable: 'Phone sign-up is not available right now. Use your email instead.',
  /** 409 NOT_READY from a sign-up, reset or contact start route when email is not configured */
  emailUnavailable: 'Email sign-up is not available right now. Use your phone number instead.',
  /** The message sent in place of a sign-up code to an identifier that already has a password */
  alreadyHaveAccount: 'You already have a Raffle Win account. Sign in, or reset your password.',
  /**
   * 409 CONTACT_IN_USE: from a verify, said only after the code proved control of the contact; from
   * /account/password/first at once, before any code is sent (after the same limits as a code)
   */
  contactInUse: 'That number or email is already on another Raffle Win account.',
  /** 409 ALREADY_REGISTERED: a claim link or first-password request for an account that has a password */
  alreadySetUp: 'This account is already set up. Sign in.',
  /** 401 AUTH_INVALID from /auth/telegram for a Telegram user with no account */
  telegramUnknown: 'Create your Raffle Win account to continue.',
  /** 401 AUTH_INVALID from /auth/telegram for an account that already has a password (mode legacy) */
  telegramHasPassword: 'Sign in with your phone or email and password.',
  /** 422 PHONE_REQUIRED: entering a raffle, sending Raffs or saving KYC without a verified phone */
  phoneRequired: 'Add and verify your phone number first.',
  /** 400 INVALID_INPUT on a sign-up, contact or claim email on the Paystack placeholder domain (spec 8.1.15) */
  reservedEmail: 'Use your own email address.',
  /** 403 ACCOUNT_SUSPENDED wherever a suspended or banned account is refused (web players have no bot to write to) */
  accountSuspended: 'This account is suspended. Contact Raffle Win support for help.',
  /** 403 FORBIDDEN: a phone shared through Telegram (PUT /v1/phone, contactProof in PUT /v1/kyc) for an account that has a password */
  phoneNeedsPassword: 'Change your phone in the app, with your password.',
} as const

/* Responses ----------------------------------------------------------------------- */

/**
 * What every route that opens or renews a session returns in its body. The
 * refresh token is never in a body: it travels only in the rw_rt cookie
 * (Set-Cookie on the same response).
 */
export interface AuthSession {
  accessToken: string
  /** Epoch ms */
  accessTokenExpiresAt: number
}

/** POST /v1/auth/signup/verify. claimed: the code attached a password to an account that already existed on Telegram */
export type SignupVerifyResult = AuthSession & { claimed: boolean }

/** POST /v1/auth/telegram (legacy accounts). needsPassword: ask for a password next (POST /v1/account/password/first) */
export type TelegramAuthResult = AuthSession & { needsPassword: boolean }

/** A one-time code is on its way (or, where the identifier is unknown, appears to be) */
export interface Challenge {
  challengeId: string
  channel: 'sms' | 'email'
  /** Masked: "+234 803 *** 4567" or "a***i@example.com" */
  sentTo: string
  /** Epoch ms when the code stops working */
  expiresAt: number
  /** Epoch ms from which "Send again" works */
  resendAt: number
  /** Only outside production and only when the channel's provider is not configured: the code itself, so the flow can be exercised */
  devCode?: string
}

/** Routes that answer "a session, or first verify a contact" return one or the other */
export function isChallenge(value: AuthSession | Challenge): value is Challenge {
  return typeof (value as Challenge).challengeId === 'string'
}

/** POST /v1/auth/claim/check: whose account the link is for */
export interface ClaimCheck {
  /** First name only */
  name: string
  maskedPhone: string | null
  /** The account has no verified phone or email: claim/complete must carry `identifier` and a code is sent to it first */
  needsContact: boolean
  balance: number
}

/** GET /v1/public/config (cached 30 s): what the signed-out screens need to know */
export interface PublicConfig {
  /** Which sign-up channels work right now (their provider is configured) */
  signup: { phone: boolean; email: boolean }
  topup: { enabled: boolean }
  env: 'development' | 'test' | 'staging' | 'production'
  /** The old bot's username while it still runs, for the claim screens; null once it is gone */
  botUsername: string | null
}

/** GET /v1/account/sessions: one signed-in device */
export interface AccountSession {
  id: string
  /** e.g. "Chrome on Android"; null when the browser said nothing useful */
  deviceLabel: string | null
  /** ISO; null = never used since it was opened */
  lastUsedAt: string | null
  createdAt: string
  /** The session making this request */
  current: boolean
}

/**
 * GET /v1/public/raffles and /v1/public/raffles/:id: the card data of the
 * signed-in list with nothing personal in it (no entrant names).
 */
export type PublicRaffle = Omit<Raffle, 'entrants'>
