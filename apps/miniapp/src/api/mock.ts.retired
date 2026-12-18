/**
 * Mock API layer.
 *
 * Every function here mimics a real async endpoint: it takes a request shape,
 * waits a little so loading states are visible, and resolves with a response
 * shape (or rejects with an ApiError). The store only ever talks to these
 * functions, so swapping in a real backend means re-implementing this file
 * with fetch() calls and keeping the signatures.
 */
import type {
  Bootstrap,
  Page,
  ReferralEarning,
  ReferralSummary,
  ReferredPerson,
  ContactPrefs,
  Entry,
  KycInput,
  LiveSnapshot,
  Profile,
  Raffle,
  StreakClaimResult,
  StreakState,
  Transaction,
  TransferLimits,
  TransferRecipient,
  TransferResult,
  VerificationStatus,
} from '@/data/types'
import { FEATURES, defaultFeatures, normalizeNigerianPhone, ordinal, type FeatureKey, type FeatureMap } from '@raffwin/shared'
import { getTelegramUser } from '@/services/telegram'
import { DEMO_ENTRANTS, TAKEN_USERNAMES, seedHistoryForUser } from '@/data/seed'
import { getRaffleStatus, isEnterable } from '@/data/raffleStatus'
import { getRateProvider, type RateQuote } from '@/services/rates'
import { telegramReferralLink } from '@raffwin/shared'
import { env } from '@/services/env'
import { loadDb, mutateDb, newId, resetDb } from './db'
import { ApiError } from './errors'

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const jitter = (base: number, spread = 250) => delay(base + Math.random() * spread)

/** Deep-ish clone so the UI never holds references into the mock database. */
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/**
 * Like the real API there is no sign-up: the demo account is created on the
 * first boot from what Telegram knows (or a demo identity in a browser).
 */
function ensureProfile(): Profile {
  const db = loadDb()
  if (db.profile) {
    // Saved by a build from before bot reminders existed: they start switched on
    if (typeof db.profile.remindersOn !== 'boolean') {
      return mutateDb((d) => Object.assign(d.profile as Profile, { remindersOn: true }))
    }
    return db.profile
  }
  const tg = getTelegramUser()
  const now = Date.now()
  const profile: Profile = {
    id: newId('usr'),
    fullName: tg ? [tg.first_name, tg.last_name].filter(Boolean).join(' ') : 'Demo Player',
    username: tg?.username?.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20) || 'demo_player',
    phone: null,
    phoneVerified: false,
    email: null,
    emailVerified: false,
    hasPassword: false,
    signupChannel: 'telegram',
    createdAt: new Date(now).toISOString(),
    telegramId: tg?.id ?? null,
    referralCode: 'DEMO2345',
    delivery: null,
    kycComplete: false,
    isAdmin: false,
    contactPrefs: { whatsapp: true, telegram: true, email: false },
    verification: { status: 'unverified', idImage: null, selfieImage: null, submittedAt: null },
    remindersOn: true,
    tagIds: [],
    rafflesBlocked: false,
    stats: { raffles: 0, drawnRaffles: 0, balance: 0, bought: 0, accountDays: 0, referrals: 0, phoneVerified: false, kycComplete: false, wins: 0 },
  }
  return mutateDb((d) => {
    d.profile = profile
    const seeded = seedHistoryForUser(profile, d.raffles, now)
    d.entries = seeded.entries
    d.transactions = seeded.transactions
    d.balance = seeded.balance
    return profile
  })
}

function requireProfile(): Profile {
  return ensureProfile()
}

/* ----------------------------------------------------------------------------
 * Feature switches. The demo turns on the two player features (Send Raffs,
 * daily streak) so they can be seen; the demo controls switch them.
 * -------------------------------------------------------------------------- */

function demoFeatures(): FeatureMap {
  return { ...defaultFeatures(), raffs_transfer: true, daily_streak: true }
}

function featuresNow(): FeatureMap {
  return { ...demoFeatures(), ...(loadDb().features ?? {}) }
}

function requireFeature(key: FeatureKey): void {
  if (!featuresNow()[key]) throw new ApiError('FEATURE_OFF', `${FEATURES[key].name} is not available right now.`)
}

/** Demo control only: what a super admin's switch does in the real app. */
export async function setDemoFeature(key: FeatureKey, on: boolean): Promise<FeatureMap> {
  await jitter(200)
  mutateDb((db) => {
    db.features = { ...(db.features ?? {}), [key]: on }
  })
  return featuresNow()
}

/* ----------------------------------------------------------------------------
 * Boot / session
 * -------------------------------------------------------------------------- */

export async function getBootstrap(): Promise<Bootstrap> {
  await jitter(500)
  ensureProfile()
  const db = loadDb()
  return clone({
    profile: db.profile,
    onboardingComplete: db.onboardingComplete,
    balance: db.balance,
    raffles: db.raffles,
    entries: db.entries,
    transactions: db.transactions,
    features: featuresNow(),
    // The demo has no bot, so nobody is ever away long enough for a come-back offer
    welcomeBack: null,
  })
}

export async function resetDemo(): Promise<Bootstrap> {
  await jitter(400)
  resetDb()
  return getBootstrap()
}

export async function signOut(): Promise<void> {
  await jitter(300)
  resetDb()
}

/* ----------------------------------------------------------------------------
 * Auth / profile
 * -------------------------------------------------------------------------- */

export async function checkUsername(username: string): Promise<{ available: boolean }> {
  await jitter(350, 350)
  const u = username.trim().toLowerCase()
  const taken = (TAKEN_USERNAMES as readonly string[]).includes(u)
  return { available: !taken }
}

/** KYC in the demo: the phone is typed (there is no Telegram to share it), everything else as live. */
export async function saveKyc(input: KycInput): Promise<Profile> {
  await jitter(700, 300)
  requireProfile()
  const phone = input.phone ? normalizeNigerianPhone(input.phone) : null
  return clone(
    mutateDb((db) => {
      const p = db.profile as Profile
      if (!phone && !p.phone) throw new ApiError('PHONE_NOT_VERIFIED', 'Enter your phone number so the courier can call you.')
      p.fullName = input.fullName.trim()
      if (phone) p.phone = phone
      p.delivery = { state: input.state.trim(), city: input.city.trim(), motorPark: input.motorPark.trim() }
      p.kycComplete = true
      return p
    }),
  )
}

export async function completeOnboarding(): Promise<{ onboardingComplete: boolean }> {
  await jitter(300)
  requireProfile()
  mutateDb((db) => {
    db.onboardingComplete = true
  })
  return { onboardingComplete: true }
}

export async function getProfile(): Promise<Profile> {
  await jitter(300)
  return clone(requireProfile())
}

export async function updateProfile(
  patch: Partial<Pick<Profile, 'fullName' | 'phone' | 'email' | 'username'>>,
): Promise<Profile> {
  await jitter(600, 300)
  requireProfile()
  return clone(
    mutateDb((db) => {
      const p = db.profile as Profile
      if (patch.fullName !== undefined) p.fullName = patch.fullName.trim()
      if (patch.phone !== undefined) p.phone = patch.phone
      if (patch.email !== undefined) p.email = patch.email?.trim().toLowerCase() ?? null
      if (patch.username !== undefined) {
        const u = patch.username.trim().toLowerCase()
        if (u !== p.username && (TAKEN_USERNAMES as readonly string[]).includes(u)) {
          throw new ApiError('USERNAME_TAKEN', 'That username is already taken.')
        }
        p.username = u
      }
      return p
    }),
  )
}

export async function updateContactPrefs(prefs: ContactPrefs): Promise<Profile> {
  await jitter(250)
  requireProfile()
  return clone(
    mutateDb((db) => {
      const p = db.profile as Profile
      p.contactPrefs = { ...prefs }
      return p
    }),
  )
}

/** The phone number inside a Telegram contact share (display data; the real API verifies the signature). */
function phoneFromProof(proof: string): string | null {
  try {
    const contact = new URLSearchParams(proof).get('contact')
    if (!contact) return null
    const parsed = JSON.parse(contact) as { phone_number?: unknown }
    return typeof parsed.phone_number === 'string' ? parsed.phone_number : null
  } catch (error) {
    console.info('[mock] contact share not readable, treating it as a typed demo number', error)
    return null
  }
}

/**
 * Phone in the demo: inside Telegram the share carries the number; in a plain
 * browser there is nothing to share, so the demo passes the typed number.
 */
export async function savePhone(contactProof: string): Promise<Profile> {
  await jitter(600, 300)
  requireProfile()
  const fromTelegram = phoneFromProof(contactProof)
  const phone = normalizeNigerianPhone(fromTelegram ?? contactProof)
  if (!phone) {
    throw new ApiError(
      'PHONE_NOT_VERIFIED',
      fromTelegram
        ? 'Your Telegram account uses a number outside Nigeria. Raffle Win delivers in Nigeria only.'
        : 'Enter a Nigerian mobile number, like 0803 123 4567.',
    )
  }
  return clone(
    mutateDb((db) => {
      const p = db.profile as Profile
      p.phone = phone
      p.phoneVerified = !!fromTelegram
      return p
    }),
  )
}

export async function setReminders(on: boolean): Promise<Profile> {
  await jitter(250)
  requireProfile()
  return clone(
    mutateDb((db) => {
      const p = db.profile as Profile
      p.remindersOn = on
      return p
    }),
  )
}

export async function submitVerification(input: {
  idImage: string
  selfieImage: string
}): Promise<Profile> {
  await jitter(1200, 400)
  requireProfile()
  return clone(
    mutateDb((db) => {
      const p = db.profile as Profile
      p.verification = {
        status: 'pending',
        idImage: input.idImage,
        selfieImage: input.selfieImage,
        submittedAt: new Date().toISOString(),
      }
      return p
    }),
  )
}

/** Demo control only: flips the review outcome so the "Verified" state can be shown. */
export async function setVerificationStatus(status: VerificationStatus): Promise<Profile> {
  await jitter(300)
  requireProfile()
  return clone(
    mutateDb((db) => {
      const p = db.profile as Profile
      p.verification.status = status
      if (status === 'unverified') {
        p.verification.idImage = null
        p.verification.selfieImage = null
        p.verification.submittedAt = null
      }
      return p
    }),
  )
}

/* ----------------------------------------------------------------------------
 * Rates
 * -------------------------------------------------------------------------- */

export async function getRate(): Promise<RateQuote> {
  return getRateProvider().fetchRate()
}

/* ----------------------------------------------------------------------------
 * Raffles
 * -------------------------------------------------------------------------- */

/** Same shape as the live API's snapshot, read from the demo database. */
export async function startAdminSignIn(): Promise<{ ok: boolean }> {
  throw new ApiError('NOT_READY', 'The demo has no admin.')
}

export async function getLive(): Promise<LiveSnapshot> {
  await jitter(80, 60)
  const db = loadDb()
  return {
    serverTime: Date.now(),
    balance: db.balance,
    features: featuresNow(),
    raffles: db.raffles.map((r) => ({
      id: r.id,
      entriesCount: r.entriesCount,
      entriesTarget: r.entriesTarget,
      status: r.drawnAt ? 'drawn' : 'open',
      deadline: r.deadline,
      drawnAt: r.drawnAt,
      // Local demo data is never edited by an admin
      version: r.id,
    })),
  }
}

export async function getRaffles(): Promise<Raffle[]> {
  await jitter(400)
  return clone(loadDb().raffles)
}

export async function getRaffle(id: string): Promise<Raffle> {
  await jitter(300)
  const raffle = loadDb().raffles.find((r) => r.id === id)
  if (!raffle) throw new ApiError('NOT_FOUND', 'That raffle no longer exists.')
  return clone(raffle)
}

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

export async function enterRaffle(req: EnterRaffleRequest): Promise<EnterRaffleResponse> {
  await jitter(900, 500)
  const me = requireProfile()
  if (featuresNow().require_phone_for_entry && !me.phone) {
    throw new ApiError('PHONE_REQUIRED', 'Share your phone number first, so we can reach you if you win.')
  }
  const now = Date.now()
  return clone(
    mutateDb((db) => {
      const raffle = db.raffles.find((r) => r.id === req.raffleId)
      if (!raffle) throw new ApiError('NOT_FOUND', 'That raffle no longer exists.')
      if (!isEnterable(raffle, now)) throw new ApiError('RAFFLE_CLOSED', 'Entries for this raffle have closed.')
      const qty = Math.max(1, Math.floor(req.qty))
      const raffsSpent = raffle.entryPriceRaffs * qty
      if (db.balance < raffsSpent) {
        throw new ApiError('INSUFFICIENT_FUNDS', `You need ${raffsSpent - db.balance} more Raffs for this entry.`)
      }
      db.balance -= raffsSpent
      const ticketFrom = raffle.entriesCount + 1
      raffle.entriesCount += qty
      const profile = db.profile as Profile
      if (!raffle.entrants.includes(profile.username)) raffle.entrants.push(profile.username)
      const entry: Entry = {
        id: newId('en'),
        raffleId: raffle.id,
        qty,
        raffsSpent,
        ticketFrom,
        ticketTo: raffle.entriesCount,
        createdAt: new Date(now).toISOString(),
      }
      const transaction: Transaction = {
        id: newId('tx'),
        type: 'entry',
        raffs: -raffsSpent,
        naira: null,
        stars: null,
        note: `Entry: ${raffle.prizeName} x${qty}`,
        createdAt: entry.createdAt,
        status: 'completed',
      }
      db.entries.unshift(entry)
      db.transactions.unshift(transaction)
      return { entry, raffle, balance: db.balance, transaction }
    }),
  )
}

/**
 * Runs the draw for a raffle whose deadline has passed. Demo rule: winners are
 * picked at random from the entrants; if the signed-in user entered, they are
 * guaranteed one of the slots so the win flow can be demonstrated.
 * Raffs-credit prizes are paid into the balance immediately.
 */
export async function drawRaffle(raffleId: string): Promise<{ raffle: Raffle; balance: number; youWon: boolean }> {
  await jitter(600, 300)
  const now = Date.now()
  return clone(
    mutateDb((db) => {
      const raffle = db.raffles.find((r) => r.id === raffleId)
      if (!raffle) throw new ApiError('NOT_FOUND', 'That raffle no longer exists.')
      if (raffle.drawnAt) throw new ApiError('ALREADY_DRAWN', 'This raffle has already been drawn.')
      if (getRaffleStatus(raffle, now) !== 'drawing') throw new ApiError('NOT_READY', 'The deadline has not passed yet.')

      const me = db.profile?.username ?? null
      const iEntered = !!me && db.entries.some((e) => e.raffleId === raffle.id)
      const pool = raffle.entrants.filter((u) => u !== me)
      for (let i = pool.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[pool[i], pool[j]] = [pool[j], pool[i]]
      }
      const places = raffle.winners.length
      const picked = pool.slice(0, places)
      if (iEntered && me) picked.splice(Math.floor(Math.random() * places), 0, me)
      raffle.winners.forEach((slot, i) => {
        slot.username = picked[i] ?? pool[i] ?? null
        slot.name = slot.username ? `@${slot.username}` : null
        slot.ticket = slot.username ? i + 1 : null
      })
      raffle.drawnAt = new Date(now).toISOString()

      let youWon = false
      if (me) {
        const mySlot = raffle.winners.find((w) => w.username === me)
        if (mySlot) {
          youWon = true
          const credit = /([\d,]+)\s*Raffs credit/i.exec(mySlot.prizeItem)
          const raffs = credit ? Number(credit[1].replace(/,/g, '')) : 0
          db.transactions.unshift({
            id: newId('tx'),
            type: 'prize',
            raffs,
            naira: null,
            stars: null,
            note: `${places === 1 ? 'Prize' : `${ordinal(mySlot.position)} place prize`}: ${raffle.prizeName} raffle`,
            createdAt: raffle.drawnAt,
            status: 'completed',
          })
          db.balance += raffs
        }
      }
      return { raffle, balance: db.balance, youWon }
    }),
  )
}

/* ----------------------------------------------------------------------------
 * Wallet
 * -------------------------------------------------------------------------- */

export interface RedeemVoucherResponse {
  raffs: number
  balance: number
  transactionId: string
}

/** Demo: any well-formed code (16 of 2-9 and A-Z without I and O) adds 100 Raffs, once per code per session */
const DEMO_VOUCHER_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const demoRedeemed = new Set<string>()

export async function redeemVoucher(code: string): Promise<RedeemVoucherResponse> {
  await jitter(900, 400)
  requireProfile()
  const normalized = code.toUpperCase().replace(/[\s-]/g, '')
  if (normalized.length !== 16 || [...normalized].some((ch) => !DEMO_VOUCHER_ALPHABET.includes(ch))) {
    throw new ApiError('INVALID_INPUT', 'That is not a code. Codes have 16 letters and numbers, like ABCD-EFGH-JKLM-NPQR.')
  }
  if (demoRedeemed.has(normalized)) throw new ApiError('INVALID_INPUT', 'That code has already been used.')
  demoRedeemed.add(normalized)
  return clone(
    mutateDb((db) => {
      db.balance += 100
      const transaction: Transaction = {
        id: newId('tx'),
        type: 'voucher',
        raffs: 100,
        naira: null,
        stars: null,
        note: `Voucher ...${normalized.slice(-4)}`,
        createdAt: new Date().toISOString(),
        status: 'completed',
      }
      db.transactions.unshift(transaction)
      return { raffs: 100, balance: db.balance, transactionId: transaction.id }
    }),
  )
}

export async function getTransactions(): Promise<Transaction[]> {
  await jitter(300)
  return clone(loadDb().transactions)
}

export async function getEntries(): Promise<Entry[]> {
  await jitter(300)
  return clone(loadDb().entries)
}

/* ----------------------------------------------------------------------------
 * Daily streak (feature daily_streak). Same rules as the API: Lagos days,
 * yesterday claimed -> streak + 1, else 1; past the end the last reward repeats.
 * -------------------------------------------------------------------------- */

const DEMO_STREAK_REWARDS = [1, 1, 2, 2, 3, 3, 5]

/** YYYY-MM-DD in Lagos (UTC+1 all year, no DST). */
function lagosDay(ms: number): string {
  return new Date(ms + 3_600_000).toISOString().slice(0, 10)
}

function dayBefore(day: string): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

function streakReward(day: number): number {
  return DEMO_STREAK_REWARDS[Math.min(day, DEMO_STREAK_REWARDS.length) - 1]
}

function streakState(checkins: { day: string; streak: number }[], now: number): StreakState {
  const today = lagosDay(now)
  const last = checkins[0] ?? null
  const claimedToday = last?.day === today
  const alive = !!last && (claimedToday || last.day === dayBefore(today))
  const current = alive && last ? last.streak : 0
  return {
    current,
    claimedToday,
    nextReward: streakReward(current + 1),
    rewards: [...DEMO_STREAK_REWARDS],
    lastClaimedDay: last?.day ?? null,
    best: checkins.reduce((max, c) => Math.max(max, c.streak), 0),
  }
}

export async function getStreak(): Promise<StreakState> {
  await jitter(250)
  requireProfile()
  requireFeature('daily_streak')
  return streakState(loadDb().checkins ?? [], Date.now())
}

export async function claimStreak(): Promise<StreakClaimResult> {
  await jitter(600, 300)
  requireProfile()
  requireFeature('daily_streak')
  const now = Date.now()
  return clone(
    mutateDb((db) => {
      const checkins = db.checkins ?? []
      const before = streakState(checkins, now)
      if (before.claimedToday) throw new ApiError('ALREADY_CLAIMED', 'You have already claimed today. Come back tomorrow.')
      const streak = before.current + 1
      const raffs = streakReward(streak)
      db.checkins = [{ day: lagosDay(now), streak }, ...checkins]
      db.balance += raffs
      db.transactions.unshift({
        id: newId('tx'),
        type: 'bonus',
        raffs,
        naira: null,
        stars: null,
        note: `Daily streak day ${streak}`,
        createdAt: new Date(now).toISOString(),
        status: 'completed',
      })
      return { state: streakState(db.checkins, now), raffs, balance: db.balance }
    }),
  )
}

/* ----------------------------------------------------------------------------
 * Send Raffs (feature raffs_transfer). The demo's other players are the
 * invented entrants; Raffs sent to them leave the demo balance.
 * -------------------------------------------------------------------------- */

const DEMO_TRANSFER_MIN = 1
const DEMO_TRANSFER_DAILY_MAX = 1000
const NOT_PLAYERS = ['admin', 'raffle', 'raffwin', 'support', 'test']

export interface SendRaffsRequest {
  /** Recipient's username, with or without @ */
  to: string
  raffs: number
  /** One per confirmation tap: a retry with the same key returns the same transfer */
  idempotencyKey: string
  note?: string
}

function sentToday(db: { transfers?: { result: TransferResult }[] }, now: number): number {
  const today = lagosDay(now)
  return (db.transfers ?? []).filter((t) => lagosDay(new Date(t.result.createdAt).getTime()) === today).reduce((sum, t) => sum + t.result.raffs, 0)
}

function demoRecipient(raw: string): TransferRecipient {
  const username = raw.trim().replace(/^@/, '').toLowerCase()
  const me = requireProfile()
  if (username === me.username) throw new ApiError('INVALID_INPUT', 'That is your own username. Send Raffs to another player.')
  const known = (DEMO_ENTRANTS as readonly string[]).includes(username) || (TAKEN_USERNAMES as readonly string[]).includes(username)
  if (!known || NOT_PLAYERS.includes(username)) throw new ApiError('NOT_FOUND', 'No Raffle Win player with that username.')
  const first = username.split('_')[0]
  return { username, displayName: first.charAt(0).toUpperCase() + first.slice(1) }
}

export async function getTransferLimits(): Promise<TransferLimits> {
  await jitter(200)
  requireProfile()
  requireFeature('raffs_transfer')
  return { minRaffs: DEMO_TRANSFER_MIN, dailyMaxRaffs: DEMO_TRANSFER_DAILY_MAX, sentToday: sentToday(loadDb(), Date.now()) }
}

export async function findRecipient(username: string): Promise<TransferRecipient> {
  await jitter(300, 200)
  requireFeature('raffs_transfer')
  return demoRecipient(username)
}

export async function sendRaffs(req: SendRaffsRequest): Promise<TransferResult> {
  await jitter(900, 400)
  const me = requireProfile()
  requireFeature('raffs_transfer')
  const done = (loadDb().transfers ?? []).find((t) => t.key === req.idempotencyKey)
  if (done) return clone(done.result)
  if (!me.phone) throw new ApiError('PHONE_REQUIRED', 'Share your phone number first. Sending Raffs needs a verified phone.')
  const to = demoRecipient(req.to)
  const raffs = Math.floor(req.raffs)
  if (raffs < DEMO_TRANSFER_MIN) throw new ApiError('INVALID_INPUT', `Send at least ${DEMO_TRANSFER_MIN} Raff.`)
  const now = Date.now()
  return clone(
    mutateDb((db) => {
      const left = DEMO_TRANSFER_DAILY_MAX - sentToday(db, now)
      if (raffs > left) {
        throw new ApiError(
          'LIMIT_REACHED',
          left > 0 ? `You can send ${left} more Raffs today.` : 'You have sent the most allowed today. Try again tomorrow.',
        )
      }
      if (db.balance < raffs) throw new ApiError('INSUFFICIENT_FUNDS', `You have ${db.balance} Raffs, not enough to send ${raffs}.`)
      db.balance -= raffs
      const createdAt = new Date(now).toISOString()
      const result: TransferResult = { id: newId('tr'), toUsername: to.username, raffs, balance: db.balance, createdAt }
      db.transfers = [{ key: req.idempotencyKey, result }, ...(db.transfers ?? [])]
      db.transactions.unshift({
        id: newId('tx'),
        type: 'transfer_out',
        raffs: -raffs,
        naira: null,
        stars: null,
        note: `Sent to @${to.username}`,
        createdAt,
        status: 'completed',
      })
      return result
    }),
  )
}

/* ----------------------------------------------------------------------------
 * Referrals (demo data: three invented friends)
 * -------------------------------------------------------------------------- */

const DEMO_FRIENDS = [
  { username: 'tunde_k', daysAgo: 9, entries: 4, raffsEarned: 20 },
  { username: 'amaka', daysAgo: 4, entries: 2, raffsEarned: 10 },
  { username: 'yusuf_b', daysAgo: 1, entries: 0, raffsEarned: 0 },
]

export async function getReferralSummary(): Promise<ReferralSummary> {
  await jitter(400)
  const profile = requireProfile()
  const lifetime = DEMO_FRIENDS.reduce((sum, f) => sum + f.raffsEarned, 0)
  return {
    code: profile.referralCode,
    link: telegramReferralLink(env.botUsername, profile.referralCode),
    peopleReferred: DEMO_FRIENDS.length,
    activeThisMonth: DEMO_FRIENDS.filter((f) => f.entries > 0).length,
    lifetimeRaffs: lifetime,
    monthRaffs: lifetime,
  }
}

export async function getReferredPeople(): Promise<Page<ReferredPerson>> {
  await jitter(400)
  requireProfile()
  const now = Date.now()
  return {
    items: DEMO_FRIENDS.map((f) => ({
      username: f.username,
      joinedAt: new Date(now - f.daysAgo * 86_400_000).toISOString(),
      entries: f.entries,
      raffsEarned: f.raffsEarned,
    })),
    nextCursor: null,
  }
}

export async function getReferralEarnings(): Promise<Page<ReferralEarning>> {
  await jitter(400)
  requireProfile()
  const now = Date.now()
  const items: ReferralEarning[] = DEMO_FRIENDS.flatMap((f, i) =>
    Array.from({ length: f.entries }, (_, n) => ({
      id: `re-demo-${i}-${n}`,
      createdAt: new Date(now - (f.daysAgo - n * 0.5) * 86_400_000).toISOString(),
      username: f.username,
      raffleName: n % 2 ? 'Oraimo FreePods 4' : 'Samsung Galaxy A15',
      entryRaffs: 50,
      earnedRaffs: 5,
    })),
  ).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return { items, nextCursor: null }
}
