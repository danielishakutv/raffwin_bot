/**
 * Request and response shapes of the player routes that have no home in
 * @raffwin/shared. They lived in the retired in-browser mock (mock.ts.retired)
 * until the web build; http.ts, the store and the feature screens import them
 * from here (or through '@/api').
 */
import type { Entry, Raffle, Transaction } from '@/data/types'

/** POST /v1/entries */
export interface EnterRaffleRequest {
  raffleId: string
  qty: number
  /** One per confirmation tap: a retry with the same key never makes a second entry */
  idempotencyKey: string
  /** Price per entry the player confirmed; the API refuses if it has changed */
  priceRaffs?: number
}

export interface EnterRaffleResponse {
  entry: Entry
  raffle: Raffle
  balance: number
  transaction: Transaction
}

/** POST /v1/vouchers/redeem */
export interface RedeemVoucherResponse {
  raffs: number
  balance: number
  transactionId: string
}

/** POST /v1/transfers */
export interface SendRaffsRequest {
  /** Recipient's username, with or without @ */
  to: string
  raffs: number
  /** One per confirmation tap: a retry with the same key returns the same transfer */
  idempotencyKey: string
  note?: string
}
