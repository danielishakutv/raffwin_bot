import type { ApiErrorCode } from '@raffwin/shared'

const STATUS: Record<ApiErrorCode, number> = {
  INSUFFICIENT_FUNDS: 409,
  RAFFLE_CLOSED: 409,
  PRICE_CHANGED: 409,
  RATE_EXPIRED: 409,
  PAYMENT_DECLINED: 402,
  USERNAME_TAKEN: 409,
  NOT_FOUND: 404,
  NOT_SIGNED_IN: 403,
  ALREADY_DRAWN: 409,
  NOT_READY: 409,
  AUTH_INVALID: 401,
  AUTH_EXPIRED: 401,
  PHONE_NOT_VERIFIED: 422,
  PHONE_IN_USE: 409,
  ALREADY_REGISTERED: 409,
  ACCOUNT_SUSPENDED: 403,
  FORBIDDEN: 403,
  APPROVAL_REQUIRED: 202,
  INVALID_INPUT: 400,
  RATE_LIMITED: 429,
  SERVER_ERROR: 500,
  FEATURE_OFF: 403,
  PHONE_REQUIRED: 422,
  ALREADY_CLAIMED: 409,
  LIMIT_REACHED: 409,
  NOT_ELIGIBLE: 403,
  // Web platform (17 Dec 2026)
  LOGIN_FAILED: 401,
  CODE_INVALID: 400,
  CONTACT_IN_USE: 409,
  TOTP_REQUIRED: 403,
  EMAIL_REQUIRED: 409,
}

/** The HTTP status a code answers with, unless the error names another (HttpErrorOptions.status) */
export function statusOf(code: ApiErrorCode): number {
  return STATUS[code]
}

export interface HttpErrorOptions {
  /**
   * Answer with this status instead of the code's usual one. For the rare case
   * the spec names both, e.g. a payment provider that did not answer is
   * NOT_READY with 502 (spec 8.2.6), while NOT_READY is otherwise 409.
   */
  status?: number
}

/** An error the client is meant to see: code, user-facing message, HTTP status. */
export class HttpError extends Error {
  readonly code: ApiErrorCode
  readonly status: number
  readonly fields?: Record<string, string>

  constructor(code: ApiErrorCode, message: string, fields?: Record<string, string>, options: HttpErrorOptions = {}) {
    super(message)
    this.name = 'HttpError'
    this.code = code
    this.status = options.status ?? STATUS[code]
    this.fields = fields
  }
}
