/**
 * Buying Raffs inside the app with Paystack (docs/WEB-APP-SPEC.md 2, 5.3 and
 * 8.2). Money paths: the caller makes one idempotencyKey per press of Pay
 * (services/ids.ts newKey()), reuses it on a retry of the same press, and makes a new
 * one after a failure or a RATE_EXPIRED (which also means: reload the options).
 */
import type { TopupBody, TopupOptions, TopupStarted, TopupStatus } from '@raffwin/shared/topup'
import { call } from './session'

/** GET /v1/topup/options: this hour's price, the packages and the limits; enabled false hides buying */
export function getTopupOptions(): Promise<TopupOptions> {
  return call<TopupOptions>('GET', '/v1/topup/options')
}

/** POST /v1/topup -> 201: then location.assign(authorizationUrl) */
export function startTopup(body: TopupBody): Promise<TopupStarted> {
  return call<TopupStarted>('POST', '/v1/topup', body)
}

/** GET /v1/topup/:reference: the "payment done" screen polls this every 3 s */
export function getTopupStatus(reference: string): Promise<TopupStatus> {
  return call<TopupStatus>('GET', `/v1/topup/${encodeURIComponent(reference)}`)
}
