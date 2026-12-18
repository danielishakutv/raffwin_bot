/**
 * The Raffle Win API, as the app calls it. There is one implementation: the
 * real API under /api (the in-browser mock retired with the Telegram build;
 * see mock.ts.retired). Development talks to a local API through the Vite proxy.
 *
 * Feature screens call these functions (or the store actions built on them);
 * nothing outside src/api builds a URL or calls fetch for player data.
 */
export * from './http'
export * from './auth'
export * from './account'
export * from './public'
export * from './topup'
export * from './inbox'
export type { EnterRaffleRequest, EnterRaffleResponse, RedeemVoucherResponse, SendRaffsRequest } from './types'

/**
 * Retiring: always true now that the mock is gone. Kept so screens that still
 * branch on it compile until they are converted; new code must not use it.
 */
export const usingRealApi = true
