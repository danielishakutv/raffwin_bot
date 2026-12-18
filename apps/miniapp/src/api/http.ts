/**
 * The player routes that existed before the web build (bootstrap, raffles,
 * wallet, profile, streak, transfers, referrals). The web-only routes are in
 * auth.ts, account.ts, public.ts, topup.ts and inbox.ts.
 *
 * A few functions are kept only so screens not yet converted to the web still
 * compile (marked "Retiring"); they refuse with NOT_READY and say so, rather
 * than pretending to work.
 */
import type {
  Bootstrap,
  Page,
  ReferralEarning,
  ReferralSummary,
  ReferredPerson,
  ContactPrefs,
  Entry,
  Profile,
  Raffle,
  KycInput,
  LiveSnapshot,
  StreakClaimResult,
  StreakState,
  Transaction,
  TransferLimits,
  TransferRecipient,
  TransferResult,
} from '@/data/types'
import type { FeatureMap } from '@raffwin/shared'
import type { RateQuote } from '@/services/rates'
import { ApiError } from './errors'
import { call, endSession } from './session'
import type { EnterRaffleRequest, EnterRaffleResponse, RedeemVoucherResponse, SendRaffsRequest } from './types'

function notYet(what: string): never {
  throw new ApiError('NOT_READY', `${what} is not switched on yet. It arrives with the next release.`)
}

/* Boot / session ------------------------------------------------------------ */

export function getBootstrap(): Promise<Bootstrap> {
  return call<Bootstrap>('GET', '/v1/bootstrap')
}

/** Retiring: the demo build is gone. Kept so Profile's demo controls compile until they are removed. */
export async function resetDemo(): Promise<Bootstrap> {
  return notYet('Resetting demo data')
}

/** Signs out on the server and forgets the session on this device (see session.ts endSession) */
export function signOut(): Promise<void> {
  return endSession()
}

/* Auth / profile ------------------------------------------------------------ */

export function checkUsername(username: string): Promise<{ available: boolean }> {
  return call('GET', `/v1/username-available?username=${encodeURIComponent(username.trim().toLowerCase())}`)
}

/** KYC: name and the nearest motor park (never a house address). The phone is the verified one on the account. */
export function saveKyc(input: KycInput): Promise<Profile> {
  return call<Profile>('PUT', '/v1/kyc', {
    fullName: input.fullName,
    state: input.state,
    city: input.city,
    motorPark: input.motorPark,
    ...(input.contactProof ? { contactProof: input.contactProof } : {}),
  })
}

export function completeOnboarding(): Promise<{ onboardingComplete: boolean }> {
  return call('POST', '/v1/onboarding/complete')
}

export function getProfile(): Promise<Profile> {
  return call('GET', '/v1/profile')
}

/**
 * Name and username only. Phone and email change through the code flow in
 * account.ts (startContactChange, verifyContactChange); the API refuses them here.
 */
export function updateProfile(patch: Partial<Pick<Profile, 'fullName' | 'username'>>): Promise<Profile> {
  return call('PATCH', '/v1/profile', { fullName: patch.fullName, username: patch.username })
}

export function updateContactPrefs(prefs: ContactPrefs): Promise<Profile> {
  return call('PUT', '/v1/profile/contact-prefs', prefs)
}

/** Retiring: the phone from Telegram's signed contact share. The web adds a phone with account.ts startContactChange. */
export function savePhone(contactProof: string): Promise<Profile> {
  return call<Profile>('PUT', '/v1/phone', { contactProof })
}

/** Whether this player gets reminders and come-back offers. */
export function setReminders(on: boolean): Promise<Profile> {
  return call<Profile>('PUT', '/v1/profile/reminders', { on })
}

/** Retiring: demo-only */
export async function submitVerification(): Promise<Profile> {
  return notYet('Identity verification')
}

/** Retiring: demo-only */
export async function setVerificationStatus(): Promise<Profile> {
  return notYet('The verification demo switch')
}

/** Retiring: demo-only; a super admin switches features in the admin. */
export async function setDemoFeature(): Promise<FeatureMap> {
  return notYet('The feature demo switch')
}

/* Rates ---------------------------------------------------------------------- */

export function getRate(): Promise<RateQuote> {
  return call<RateQuote>('GET', '/v1/rate')
}

/* Raffles -------------------------------------------------------------------- */

/** Retiring: the old Admin card asked the bot to start an admin sign-in. The admin lives on its own host now. */
export function startAdminSignIn(): Promise<{ ok: boolean }> {
  return call('POST', '/v1/admin-signin')
}

/** The small snapshot polled every few seconds (counts, balance, raffle states, unread inbox). */
export function getLive(): Promise<LiveSnapshot> {
  return call<LiveSnapshot>('GET', '/v1/live')
}

export function getRaffles(): Promise<Raffle[]> {
  return call<Raffle[]>('GET', '/v1/raffles')
}

export function getRaffle(id: string): Promise<Raffle> {
  return call<Raffle>('GET', `/v1/raffles/${encodeURIComponent(id)}`)
}

export function enterRaffle(req: EnterRaffleRequest): Promise<EnterRaffleResponse> {
  return call<EnterRaffleResponse>('POST', '/v1/entries', req)
}

/** Retiring: draws run on the server; the demo drew in the browser. */
export async function drawRaffle(): Promise<{ raffle: Raffle; balance: number; youWon: boolean }> {
  return notYet('Draws')
}

/* Wallet --------------------------------------------------------------------- */

export function redeemVoucher(code: string): Promise<RedeemVoucherResponse> {
  return call<RedeemVoucherResponse>('POST', '/v1/vouchers/redeem', { code })
}

export function getTransactions(): Promise<Transaction[]> {
  return call<Transaction[]>('GET', '/v1/transactions')
}

export function getEntries(): Promise<Entry[]> {
  return call<Entry[]>('GET', '/v1/entries')
}

/* Daily streak (feature daily_streak) ------------------------------------------ */

export function getStreak(): Promise<StreakState> {
  return call<StreakState>('GET', '/v1/streak')
}

export function claimStreak(): Promise<StreakClaimResult> {
  return call<StreakClaimResult>('POST', '/v1/streak/claim')
}

/* Send Raffs (feature raffs_transfer) ------------------------------------------ */

export function getTransferLimits(): Promise<TransferLimits> {
  return call<TransferLimits>('GET', '/v1/transfers/limits')
}

export function findRecipient(username: string): Promise<TransferRecipient> {
  const u = username.trim().replace(/^@/, '').toLowerCase()
  return call<TransferRecipient>('GET', `/v1/transfers/recipient?username=${encodeURIComponent(u)}`)
}

export function sendRaffs(req: SendRaffsRequest): Promise<TransferResult> {
  return call<TransferResult>('POST', '/v1/transfers', req)
}

/* Referrals ------------------------------------------------------------------ */

export function getReferralSummary(): Promise<ReferralSummary> {
  return call<ReferralSummary>('GET', '/v1/referrals/summary')
}

export function getReferredPeople(cursor?: string): Promise<Page<ReferredPerson>> {
  return call('GET', `/v1/referrals/people${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
}

export function getReferralEarnings(cursor?: string): Promise<Page<ReferralEarning>> {
  return call('GET', `/v1/referrals/earnings${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
}
