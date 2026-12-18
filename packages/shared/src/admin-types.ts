/** Shapes the admin API returns, shared with the admin dashboard. */
import type { FeatureKey } from './features'
import type { Fallback, GuardParams, GuardResult, RaffleMode, RaffleOutcome, RafflePlan, RewardKind } from './guard'
import type { GuardSettingsBody } from './admin-schemas'
import type { Audience, SystemTag, TagColor } from './audience'
import type { EntryCondition, RulePurpose } from './entry-rules'
import type { ImageStyle, RaffleImage } from './image-style'

/**
 * A role key (admin_roles.key): one of the five every installation starts
 * with, or a role made in Settings > Roles. Compare with 'super_admin' for the
 * system role; ask `permissions` for everything else.
 */
export type AdminRole = string
/** The roles seeded at install (DEFAULT_ROLES in admin-web.ts has their permissions) */
export const BUILT_IN_ADMIN_ROLES = ['super_admin', 'raffle_manager', 'finance', 'support', 'viewer'] as const
export type BuiltInAdminRole = (typeof BUILT_IN_ADMIN_ROLES)[number]

export interface AdminMe {
  id: string
  name: string
  telegramId: number | null
  role: AdminRole
  /** The role's name as it reads now (roles can be renamed) */
  roleName: string
  permissions: string[]
  /** How this session signed in: the old bot's Open admin button, or the browser sign-in */
  channel: 'telegram' | 'browser'
  /** Two admins marked this account at risk: no trusted devices, full checks on every sign-in */
  atRisk: boolean
  /** This session came from a trusted device */
  trustedDevice: boolean
  /** The admin's own email, or null while they have none (My account asks for it) */
  email: string | null
  emailVerified: boolean
  /** An authenticator app is set up on this account */
  totpEnrolled: boolean
  /**
   * The "Protect this account with an authenticator app" card: shown after a
   * sign-in without one. dismissals counts how often it was closed; once
   * mustEnrol is true every route but /me/* and /auth/logout answers
   * TOTP_REQUIRED until an authenticator is confirmed.
   */
  protect: { show: boolean; dismissals: number; mustEnrol: boolean }
}

/**
 * POST /admin/v1/auth/web/start: the three secrets were accepted; this says
 * what the second step is (spec 4.1). The same shape as
 * AdminSecondStepChallenge in admin-web.ts.
 */
export interface AdminWebLoginChallenge {
  challengeId: string
  expiresAt: number
  /** totp: the authenticator app; email or telegram: a code was sent; enrol: set up an authenticator now */
  method: 'totp' | 'email' | 'telegram' | 'enrol'
  /** Where a code went, masked, e.g. "a***i@example.com" or "@tok***"; absent for totp and enrol */
  sentTo?: string
  /** method 'enrol' only */
  enrol?: { secret: string; otpauthUri: string }
}

/** POST /admin/v1/auth/telegram */
export interface AdminLoginResponse {
  /** Bearer token for the admin API: keep in memory only */
  token: string
  expiresAt: number
  /** The session ends after this many minutes without a request (longer for super admins) */
  idleMinutes: number
  admin: AdminMe
  /** Set when this sign-in trusted the device: keep it on this device only (never send it anywhere else) */
  deviceToken?: string | null
  /**
   * Only after a sign-in that enrolled an authenticator (method 'enrol'): the
   * ten single-use recovery codes, shown once and never again
   */
  recoveryCodes?: string[]
}

/** A device an admin has trusted (Settings > My devices) */
export interface AdminDevice {
  id: string
  channel: 'telegram' | 'browser'
  label: string
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
  revokedReason: string | null
  /** The device this session came from */
  current: boolean
}

/** GET /admin/v1/team: every admin, as any admin may see them, for marking an account at risk */
export interface AdminTeamMember {
  id: string
  name: string
  role: AdminRole
  status: 'active' | 'disabled'
  atRisk: boolean
  riskFlaggedAt: string | null
  riskReason: string | null
  isMe: boolean
  /** A request waiting for a second admin, if any */
  pending: { approvalId: string; action: 'admin_risk_flag' | 'admin_risk_clear'; requestedBy: string; reason: string; requestedByMe: boolean } | null
}

export interface AdminPrize {
  position: number
  prizeItem: string
  prizeType: 'physical' | 'raffs_credit'
  raffsValue: number
  costNaira: number
  winnerUsername: string | null
  /** The winner's verified phone, to arrange delivery (null until drawn, or if they have none) */
  winnerPhone?: string | null
  winnerTicket: number | null
}

export interface AdminRaffle {
  id: string
  slug: string
  status: 'draft' | 'open' | 'drawing' | 'drawn' | 'cancelled'
  prizeName: string
  model: string
  category: string
  kind: string
  hue: number
  imageUrl: string | null
  imageStyle: ImageStyle | null
  images: RaffleImage[]
  audience: Audience
  marketPriceNaira: number
  entryPriceRaffs: number
  entriesTarget: number
  entriesCount: number
  /** entriesCount x entryPriceRaffs */
  raffsCollected: number
  deadline: string
  description: string
  rules: string[]
  prizes: AdminPrize[]
  seedCommitment: string | null
  /** "Run again": the raffle this one was copied from */
  copiedFrom: { id: string; prizeName: string } | null
  openedAt: string | null
  drawnAt: string | null
  cancelledAt: string | null
  /** Deleted: gone from the admin list and the Mini App; every record behind it is kept in the database */
  deletedAt: string | null
  /** Archived (drawn or cancelled only): gone from the Mini App, kept here under Archived */
  archivedAt: string | null
  /** The admin who archived it */
  archivedBy: string | null
  createdAt: string
  /** The money guard as saved; 'classic' = from before the guard */
  mode: RaffleMode
  threshold: number | null
  fallback: Fallback
  deliveryNaira: number
  /** Locked when the raffle opened; null for drafts and classic raffles */
  plan: RafflePlan | null
  outcome: RaffleOutcome | null
  /** Drafts: the guard on the current settings, and why it would refuse to publish (null = it can open) */
  /**
   * Drafts: problem = cannot publish until fixed (missing costs, nothing per entry);
   * warning = below the target, so it can only open as a promotion (super admin),
   * with the loss it risks
   */
  check: { result: GuardResult; problem: string | null; warning: GuardWarning | null } | null
  /** Consolation winners, once drawn that way */
  rewards: AdminReward[]
}

/** A consolation reward (at most 3 per raffle) */
export interface AdminReward {
  id: string
  raffleId: string
  raffleName: string
  position: number
  ticket: number
  username: string | null
  /** The phone on file at the draw: where airtime or data goes */
  phone: string | null
  kind: RewardKind
  amountNaira: number
  raffs: number
  status: 'pending' | 'sent' | 'credited'
  network: string | null
  sentReference: string | null
  sentNote: string | null
  sentBy: string | null
  sentAt: string | null
  createdAt: string
}

/** GET /admin/v1/guard: the settings and what the guard works with right now */
export interface AdminGuard {
  settings: GuardSettingsBody
  params: GuardParams
}

export interface AdminTag {
  id: string
  name: string
  color: TagColor
  description: string
  public: boolean
  isDefault: boolean
  blocksEntries: boolean
  system: SystemTag | null
  /** Players carrying it now */
  players: number
  archivedAt: string | null
}

export interface AdminUserSummary {
  id: string
  /** Null for an account made on the web */
  telegramId: number | null
  username: string | null
  fullName: string | null
  phone: string | null
  /** Verified addresses only */
  email: string | null
  emailVerified: boolean
  /** False = a Telegram-era account nobody has claimed yet (it cannot sign in on the web) */
  hasPassword: boolean
  /** When a Telegram-era account got its password; null for web accounts and unclaimed ones */
  claimedAt: string | null
  status: 'active' | 'suspended' | 'banned'
  balance: number
  signedUpAt: string | null
  lastSeenAt: string | null
  referredByUsername: string | null
  /** True when the phone was proved: a code typed back, or Telegram's signed contact share */
  phoneVerified: boolean
  /** The player blocked the old bot (or deleted their Telegram account): bot messages cannot reach them */
  botBlocked: boolean
  /** Tags on this player */
  tagIds: string[]
}

export interface AdminLedgerRow {
  id: string
  type: string
  raffs: number
  stars: number | null
  balanceAfter: number
  note: string
  createdAt: string
}

export interface AdminUserDetail {
  user: AdminUserSummary & { referralCode: string; tgUsername: string | null; createdAt: string }
  /** The admin account bound to this player's Telegram account, if there is one */
  admin: { name: string; role: AdminRole; status: 'active' | 'disabled' } | null
  /** SUM(ledger) recomputed now; must equal user.balance */
  ledgerBalance: number
  ledger: AdminLedgerRow[]
  entries: { id: string; raffleName: string; qty: number; raffsSpent: number; ticketFrom: number; ticketTo: number; createdAt: string }[]
  sessions: { id: string; createdAt: string; expiresAt: string; revokedAt: string | null; revokedReason: string | null }[]
  referrals: { people: number; raffsEarned: number }
  /** Reminders, offers and the streak */
  engagement: {
    remindersOn: boolean
    nextReminderAt: string | null
    remindersSinceLastOpen: number
    lastReminderAt: string | null
    botBlockedAt: string | null
    streak: { current: number; best: number; lastClaimedDay: string | null }
    comebackOffers: { offeredAt: string; expiresAt: string; claimedAt: string | null; raffs: number }[]
  }
  /** Every feature as it applies to this player */
  features: AdminUserFeature[]
  /** Latest bot messages to this player */
  notifications: AdminNotification[]
  /** Delivery details from KYC, for reaching a winner */
  delivery: { state: string; city: string; motorPark: string } | null
}

export interface AdminUserFeature {
  key: FeatureKey
  name: string
  /** The switch for everyone */
  global: boolean
  /** This player's own override, or null */
  override: boolean | null
  /** The live override's id (to clear it), or null when there is none */
  overrideId: string | null
  /** What applies: override ?? global */
  effective: boolean
}

export interface AdminFeature {
  key: FeatureKey
  name: string
  description: string
  audience: 'player' | 'automation'
  /** The switch for everyone */
  enabled: boolean
  defaultEnabled: boolean
  /** Suggested announcement when turning it on for everyone, or null */
  announce: string | null
  /** Live per-player overrides */
  overrides: { on: number; off: number }
  updatedAt: string | null
  updatedBy: string | null
}

export interface AdminFeatureOverride {
  id: string
  userId: string
  username: string | null
  telegramId: number | null
  enabled: boolean
  note: string
  createdAt: string
  createdBy: string | null
}

export type NotificationKind =
  | 'reminder'
  | 'comeback'
  | 'announcement'
  | 'feature'
  | 'raffle_new'
  | 'raffle_cancelled'
  | 'raffle_drawn'
  | 'raffle_won'
  | 'raffle_soon'
  | 'credit'
  | 'purchase'
  | 'transfer'
  | 'referral'
  | 'system'

export interface AdminNotification {
  id: string
  /** telegram, inapp, sms or email */
  channel: 'telegram' | 'inapp' | 'sms' | 'email'
  kind: NotificationKind
  /** Which reminder text (r01..r16) or template, when there is one */
  templateKey: string | null
  username: string | null
  text: string
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'skipped'
  attempts: number
  error: string | null
  notBefore: string
  sentAt: string | null
  createdAt: string
}

export interface AdminBroadcast {
  id: string
  kind: 'announcement' | 'feature' | 'raffle_new' | 'raffle_cancelled' | 'raffle_drawn' | 'raffle_soon'
  title: string
  text: string
  openButton: boolean
  /** Human-readable audience, e.g. "Everyone" or "Inactive 3+ days" */
  audienceLabel: string
  /** The channels it went on */
  channels: ('telegram' | 'inapp' | 'sms' | 'email')[]
  smsText: string | null
  emailSubject: string | null
  /** Each Telegram message carried that player's own account link */
  claimLink: boolean
  status: 'fanning_out' | 'sending' | 'done' | 'cancelled'
  /** Messages queued so far, over every channel */
  total: number
  sent: number
  /** The provider refused or errored after retries */
  failed: number
  /** Not attempted: stopped by an admin, the player could not be reached, or was suspended */
  skipped: number
  pending: number
  /** The same counts per channel; a channel with no message yet is left out */
  byChannel?: Partial<Record<'telegram' | 'inapp' | 'sms' | 'email', { total: number; sent: number; failed: number; skipped: number; pending: number }>>
  createdBy: string | null
  createdAt: string
  finishedAt: string | null
}

/** One of the rotating reminder texts, for the admin to read */
export interface AdminReminderText {
  key: string
  text: string
}

export interface AdminEngagement {
  reminderMinHours: number
  reminderMaxHours: number
  maxRemindersPerSpell: number
  quietStartHour: number
  quietEndHour: number
  comebackAfterHours: number
  comebackRaffs: number
  comebackCooldownDays: number
  streakRewards: number[]
  transferMinRaffs: number
  transferDailyMaxRaffs: number
  /** messaging.email_kinds and messaging.sms_kinds: automatic messages that also go by email or text */
  emailKinds: NotificationKind[]
  smsKinds: NotificationKind[]
  reminderTexts: AdminReminderText[]
  /** Outbox health */
  outbox: { pending: number; sentLast24h: number; failedLast24h: number; blockedPlayers: number }
}

export interface AdminApproval {
  id: string
  action: 'rate_base_change' | 'balance_adjustment' | 'raffle_cancel' | 'admin_risk_flag' | 'admin_risk_clear' | 'sales_options_change' | 'voucher_batch_create' | 'balance_adjustment_bulk' | 'raffle_delete'
  /** One line a human can approve or reject from */
  summary: string
  payload: Record<string, unknown>
  reason: string
  status: 'pending' | 'approved' | 'rejected' | 'failed'
  requestedBy: string
  requestedByAdminId: string
  decidedBy: string | null
  decidedAt: string | null
  result: unknown
  expiresAt: string
  createdAt: string
}

export interface AdminSecurityEvent {
  id: string
  occurredAt: string
  severity: 'low' | 'medium' | 'high' | 'critical'
  category: string
  kind: string
  ipHash: string | null
  userId: string | null
  route: string | null
  requestId: string | null
  details: unknown
  actionTaken: string
}

export interface AdminAuditRow {
  seq: number
  createdAt: string
  admin: string | null
  action: string
  targetType: string | null
  targetId: string | null
  before: unknown
  after: unknown
}

/** This hour's price of a Raff and the base it moves from (GET /admin/v1/rate, any signed-in admin) */
export interface AdminRate {
  /** This hour's quote: what a Raff sells for right now */
  nairaPerRaff: number
  /** The base set in Settings > Rate and sales */
  baseNairaPerRaff: number
  /** This hour's move from the base, in % (negative = cheaper) */
  movePct: number
  expiresAt: string
}

export interface AdminOverview {
  users: { total: number; signedUp: number; signedUpToday: number; activeLast7Days: number }
  /** All time: Raffs spent on entries (net of refunds) and their Naira value at the current base rate */
  raised: { raffs: number; naira: number; nairaPerRaff: number }
  entries: { today: number; raffsToday: number }
  raffles: { open: number; drafts: number }
  /** Sum of every balance: Raffs Raffle Win owes its players */
  raffsOutstanding: number
  /** SUM(ledger) == SUM(balance_cache) across all users */
  ledgerConsistent: boolean
  pendingApprovals: number
  securityLast24h: Record<'low' | 'medium' | 'high' | 'critical', number>
  rate: AdminRate
  /** Players with a phone on file (verified through Telegram) and without */
  phones: { withPhone: number; withoutPhone: number }
  /** Bot reach: players who blocked the bot can get no messages */
  bot: { reachable: number; blocked: number; sentLast24h: number; pending: number }
  /** Consolation airtime and data still to send */
  rewardsPending: number
}

export interface AdminExpense {
  id: string
  raffleId: string | null
  raffleName: string | null
  category: string
  amountNaira: number
  spentOn: string
  note: string
  createdBy: string
  voidedAt: string | null
  voidReason: string | null
}

export interface FinancePrize {
  position: number
  prizeItem: string
  prizeType: 'physical' | 'raffs_credit'
  /** Physical: what you paid. Raffs credit: its Raffs value at the report rate */
  costNaira: number
  raffsValue: number
}

export interface FinanceRaffle {
  id: string
  prizeName: string
  status: string
  deadline: string
  entryPriceRaffs: number
  entriesSold: number
  entriesTarget: number
  /** Raffs spent on entries in the period, net of refunds */
  raisedRaffs: number
  raisedNaira: number
  refundedRaffs: number
  prizes: FinancePrize[]
  /** Counted for open, drawing and drawn raffles; 0 for drafts and cancelled ones */
  prizeCostNaira: number
  referralRaffs: number
  referralNaira: number
  expensesNaira: number
  /** raised - prize cost - referral payouts - linked expenses */
  marginNaira: number
  /** A promotion's loss, recorded as marketing cost when it was drawn (already inside marginNaira) */
  marketingNaira: number
}

export interface AdminFinance {
  period: { from: string | null; to: string | null }
  /** Report rate: the base naira price of a Raff (Settings > Rate and sales) */
  nairaPerRaff: number
  raffles: FinanceRaffle[]
  totals: {
    raisedRaffs: number
    raisedNaira: number
    prizeCostNaira: number
    referralNaira: number
    raffleExpensesNaira: number
    generalExpensesNaira: number
    /** Sum of raffle margins minus general expenses */
    profitNaira: number
    /** Promotions: losses you chose to fund, recorded as marketing cost (already inside profitNaira) */
    marketingNaira: number
  }
  /** Each promotion's recorded marketing cost in the period */
  marketing: AdminMarketingCost[]
  /** Real money in: naira paid on the sales site, and the Raffs it bought (bonus included) */
  cash: { purchases: number; nairaReceived: number; raffsSold: number; bonusRaffs: number }
  /** Raffs handed out without payment in the period: bonuses, admin credits, Raffs prizes, referral pay */
  freeRaffs: { bonus: number; adjustments: number; prizes: number; referrals: number }
  /** Raffs players hold right now: what Raffle Win owes in entries */
  outstandingRaffs: number
}

export interface AdminVoucherBatch {
  id: string
  vendor: string
  note: string
  valueRaffs: number
  count: number
  redeemed: number
  voided: number
  expiresAt: string | null
  createdAt: string
  /** When the codes were generated and handed over; null = approved, not yet issued */
  codesIssuedAt: string | null
  voidedAt: string | null
  voidReason: string | null
  status: 'ready' | 'issued' | 'expired' | 'void'
}

export type AdminVoucherLookup =
  | { found: false }
  | {
      found: true
      status: 'active' | 'redeemed' | 'void' | 'expired'
      batchId: string
      vendor: string
      valueRaffs: number
      expiresAt: string | null
      redeemedAt: string | null
      redeemedBy: { userId: string; username: string | null; telegramId: number | null } | null
    }

export interface AdminSettings {
  /** The base price and how far each hour may move from it */
  rate: { nairaPerRaff: number; moveMinPct: number; moveMaxPct: number }
  /** What the sales site offers */
  sales: { packages: { naira: number; bonusPercent: number; label: string | null }[]; minNaira: number; maxNaira: number }
  maxEntriesPerUserPerRaffle: number | null
  dailySpendRaffs: number | null
}

/** GET /admin/v1/system/reset: what a reset would clear, counted now */
export interface AdminResetPreview {
  /** False until the server has a backup folder (RESET_BACKUP_DIR); resets are refused without one */
  available: boolean
  /** What to type to confirm, e.g. RESET LIVE */
  phrase: string
  env: 'production' | 'staging' | 'development' | 'test'
  counts: {
    players: number
    raffles: number
    entries: number
    ledgerLines: number
    raffsInBalances: number
    /** Raffs records that are not a purchase or a voucher redemption (what Test money removes) */
    testMoneyLines: number
    /** Raffs players bought or redeemed: every balance together after Test money */
    raffsPaidFor: number
    purchases: number
    vouchers: number
    expenses: number
    transfers: number
    broadcasts: number
    notifications: number
  }
}

/** What a reset or a player delete did */
export interface AdminResetResult {
  backupFile: string
  /** Rows removed per table */
  deleted: Record<string, number>
  /** Rows changed to stay consistent (winners cleared, tickets renumbered, balances rebuilt...) */
  updated: Record<string, number>
}

/** Why a draft is below the guard's target, and what it risks if published as a promotion */
export interface GuardWarning {
  text: string
  /** Lost if it draws at its threshold (0 = it still pays, only the margin is short) */
  lossAtThresholdNaira: number
  /** Lost in the worst case: the prizes drawn with the fewest entries a draw allows */
  worstLossNaira: number
  worstEntries: number
}

/** A promotion's loss, recorded when its prizes were drawn */
export interface AdminMarketingCost {
  id: string
  raffleId: string
  prizeName: string
  amountNaira: number
  costNaira: number
  incomeNaira: number
  sold: number
  reason: string
  approvedBy: string | null
  createdAt: string
}

/** An entry rule in the admin: how many raffles use it */
export interface AdminEntryRule {
  id: string
  name: string
  description: string
  match: 'all' | 'any'
  /** entry: "Who can enter"; win: "Who can win" (checked at the draw) */
  purpose: RulePurpose
  conditions: EntryCondition[]
  /** Open or draft raffles that use it */
  raffles: number
  archivedAt: string | null
}

/* Analytics (owner, 12 Dec) --------------------------------------------------- */

export const ANALYTICS_PERIODS = [7, 30, 90] as const
export type AnalyticsPeriod = (typeof ANALYTICS_PERIODS)[number]

/** One Lagos day */
export interface AnalyticsDay {
  day: string
  /** Players who visited, entered, topped up or claimed a streak that day */
  active: number
  newPlayers: number
  visits: number
  tickets: number
  entrants: number
  raffsSpent: number
  /** Raffs bought (Paystack) or redeemed (vouchers) */
  topUpRaffs: number
  paystackNaira: number
  payers: number
}

export interface AnalyticsRaffle {
  id: string
  prizeName: string
  status: string
  openedAt: string | null
  hoursOpen: number | null
  /** Players who opened its page (tracked since `tracking.since`) */
  viewers: number
  /** Players who opened its Enter sheet */
  enterOpens: number
  entrants: number
  tickets: number
  target: number
  raffsRaised: number
  /** Entrants who came back for more tickets */
  repeatEntrants: number
}

export interface AnalyticsSegmentPlayer {
  id: string
  username: string | null
  balance: number
  spentRaffs: number
  /** Last Lagos day they were active; null = never */
  lastActive: string | null
}

export interface AnalyticsSegment {
  key: 'new' | 'regulars' | 'at_risk' | 'dormant' | 'idle_balance' | 'never_entered' | 'top_spenders'
  count: number
  /** Up to 20, biggest spenders first */
  players: AnalyticsSegmentPlayer[]
}

export interface AdminAnalytics {
  period: { days: AnalyticsPeriod; from: string; to: string }
  /** First in-app action recorded: screens, views, visits and the visits heatmap start here */
  tracking: { since: string | null }
  pulse: {
    players: number
    activeToday: number
    active7: number
    active30: number
    /** Average daily active players over the last 7 days, as a share of active30 (DAU/MAU) */
    stickinessPct: number
    newInPeriod: number
    payersInPeriod: number
    firstTimePayersInPeriod: number
  }
  daily: AnalyticsDay[]
  /** Players who first opened the app in the period, step by step */
  funnel: { key: string; label: string; players: number }[]
  /** Weekly sign-up cohorts: share active in each later week (null = that week has not ended) */
  retention: { week: string; size: number; weeks: (number | null)[] }[]
  /** [weekday 0 = Monday][hour 0..23], Lagos time, over the period */
  hours: { entries: number[][]; visits: number[][] }
  raffles: AnalyticsRaffle[]
  money: {
    topUpRaffs: number
    paystackNaira: number
    paystackCount: number
    voucherRaffs: number
    voucherCount: number
    avgTopUpRaffs: number
    spentRaffs: number
    /** Raffs given free in the period: bonuses, streaks, come-back offers, referral earnings */
    freeRaffs: number
    /** All players' balances now */
    heldRaffs: number
    /** Held by players not active for 14 days or more */
    idleHeldRaffs: number
    idleHolders: number
  }
  engagement: {
    remindersSent: number
    /** Came back within 24 hours of a reminder */
    remindersReturned: number
    comebackOffered: number
    comebackClaimed: number
    streakClaims: number
    streakPlayers: number
    whatsappClicks: number
    whatsappPlayers: number
    invitesShared: number
    referralJoins: number
    referralPayers: number
    /** Now: players who blocked the bot, and who turned reminders off */
    botBlocked: number
    remindersOff: number
  }
  screens: { screen: string; views: number; players: number }[]
  segments: AnalyticsSegment[]
  devices: { platform: string; players: number }[]
  languages: { code: string; players: number }[]
}

/** A password reset link opened in the Mini App: who it is for (POST /admin/v1/auth/reset/check) */
export interface AdminResetInfo {
  /** The account has an authenticator: the reset must carry a code from it, or a recovery code */
  needsTotp?: boolean
  name: string
  /** The admin username for sign-in; shown because it is sometimes forgotten too */
  username: string | null
  role: AdminRole
  /** Super admins may also set a new master password */
  canResetMaster: boolean
  /** LIVE or TEST: their passwords differ */
  live: boolean
  expiresInMinutes: number
}
