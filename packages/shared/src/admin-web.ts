/**
 * The admin on the web (docs/WEB-APP-SPEC.md section 4 and 8.4): sign-in
 * without Telegram, the authenticator app, roles and the permission catalogue,
 * the Books, payments, alerts, and what changed for players who have no
 * Telegram account. Import from '@raffwin/shared/admin-web'.
 *
 * The older admin bodies and shapes stay in admin-schemas.ts and
 * admin-types.ts; this file holds what the web platform added.
 */
import { z } from 'zod'
import { reasonBody } from './admin-schemas'
import type { AdminMe, AdminRole } from './admin-types'
import type { Page } from './types'
import { PAYMENT_FLAG_REASONS, TOPUP_METHODS, TOPUP_ORDER_STATUSES, type PaymentFlagReason, type TopupMethod, type TopupOrderStatus } from './topup-math'
import { emailProblem } from './validation'

/* ============================================================================
 * Sign-in: the second step (spec 4.1, 8.4.1, 8.4.3)
 * ========================================================================== */

/**
 * How the second step of a sign-in is done, strongest first:
 *   totp      a 6-digit code from the admin's authenticator app (or a recovery code)
 *   email     a 6-digit code sent to the admin's email
 *   telegram  a 6-digit code from the old bot, while it still runs
 *   enrol     no second factor exists yet: set up an authenticator now to finish
 */
export const ADMIN_SECOND_STEPS = ['totp', 'email', 'telegram', 'enrol'] as const
export type AdminSecondStep = (typeof ADMIN_SECOND_STEPS)[number]

/** POST /admin/v1/auth/web/start: the three secrets were right; this is what to ask for next */
export interface AdminSecondStepChallenge {
  challengeId: string
  /** Epoch ms */
  expiresAt: number
  method: AdminSecondStep
  /** Where a code went, masked ("a***i@example.com", "@abc***"); absent for totp and enrol */
  sentTo?: string
  /** method 'enrol' only: the secret to put in an authenticator (also as a QR made locally from otpauthUri) */
  enrol?: { secret: string; otpauthUri: string }
}

/** Recovery codes are shown as XXXXX-XXXXX; typed with or without the dash, in any case */
export const RECOVERY_CODE_COUNT = 10
export const recoveryCode = z
  .string()
  .trim()
  .min(8)
  .max(24)
  .transform((v) => v.replace(/[\s-]/g, '').toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9]{10}$/, 'A recovery code is 10 letters and digits'))

const totpCode = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code')

/** How many times the "protect this account" card may be closed before an authenticator is required */
export const TOTP_PROMPT_MAX_DISMISSALS = 3

/* The authenticator app (routes under /admin/v1/me/totp) ------------------------- */

/** POST /me/totp/start: needs the current password */
export const totpStartBody = z.object({ password: z.string().trim().min(1, 'Enter your password').max(200) })
/** The secret to enrol; not active until confirmed with a code */
export interface TotpStart {
  secret: string
  otpauthUri: string
}
/** POST /me/totp/confirm */
export const totpConfirmBody = z.object({ code: totpCode })
/** The ten recovery codes, shown this once */
export interface TotpConfirmed {
  recoveryCodes: string[]
  me: AdminMe
}
/** POST /me/totp/disable */
export const totpDisableBody = z.object({ password: z.string().trim().min(1, 'Enter your password').max(200), code: totpCode })
/** POST /me/totp/dismiss (no body): closes the "protect this account" card once more; answers the new AdminMe */

/* The admin's own email (spec 8.4.2) ----------------------------------------------- */

const adminEmail = z
  .string()
  .trim()
  .max(254)
  .superRefine((v, ctx) => {
    const message = emailProblem(v)
    if (message) ctx.addIssue({ code: 'custom', message })
  })
  .transform((v) => v.toLowerCase())

/** POST /me/email/start: a code goes to the NEW address */
export const adminEmailStartBody = z.object({ email: adminEmail, password: z.string().trim().min(1, 'Enter your password').max(200) })
/** The answer of /me/email/start */
export interface AdminEmailChallenge {
  challengeId: string
  sentTo: string
  expiresAt: number
  resendAt: number
  devCode?: string
}
/** POST /me/email/verify -> AdminMe */
export const adminEmailVerifyBody = z.object({ challengeId: z.string().uuid(), code: totpCode })

/* Forgotten password by email (spec 4.1, 8.4.4) --------------------------------------- */

// Trimmed like every sign-in trims, so the password set here is the one that works there
const newAdminSecret = z.string().trim().min(12, 'Use at least 12 characters').max(200)
const resetToken = z.string().trim().min(30).max(100)

/** POST /admin/v1/auth/reset/request: always answered 200, whether or not the username exists */
export const adminResetRequestBody = z.object({ username: z.string().trim().min(1).max(64) })
/** POST /admin/v1/auth/reset/check for a link that came by email (the token is read from the #t= fragment) */
export const adminEmailResetCheckBody = z.object({ token: resetToken })
/**
 * POST /admin/v1/auth/reset/complete. An admin with an authenticator must give
 * `totp` or `recoveryCode`; a super admin may set `master` only with one of them.
 */
export const adminResetCompleteBody = z
  .object({
    token: resetToken,
    password: newAdminSecret.optional(),
    master: newAdminSecret.optional(),
    totp: totpCode.optional(),
    recoveryCode: recoveryCode.optional(),
  })
  .refine((b) => b.password !== undefined || b.master !== undefined, { message: 'Set a new password, a new master password, or both', path: ['password'] })

/**
 * POST /admin/v1/auth/reset: completing a reset link the old bot made (kept
 * until any link already sent runs out). The same second-step rule as the
 * email form (spec 8.4.4): an admin with an authenticator must give `totp` or
 * `recoveryCode`, because a Telegram account alone is not enough to replace
 * a password protected by one.
 */
export const telegramResetCompleteBody = z
  .object({
    token: z.string().min(30).max(100),
    initData: z.string().min(1).max(8192),
    password: newAdminSecret.optional(),
    master: newAdminSecret.optional(),
    totp: totpCode.optional(),
    recoveryCode: recoveryCode.optional(),
  })
  .refine((b) => b.password !== undefined || b.master !== undefined, { message: 'Set a new password, a new master password, or both', path: ['password'] })

/* ============================================================================
 * Admin accounts (spec 4.1, 4.2, 8.4.5)
 * ========================================================================== */

/** POST /admin/v1/admins: an email is required; a Telegram username no longer is */
export const adminCreateBody = z.object({
  name: z.string().trim().min(2).max(80),
  username: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_.]{3,32}$/, '3 to 32 of a-z, 0-9, dot and underscore'),
  email: adminEmail,
  telegramUsername: z
    .string()
    .trim()
    .toLowerCase()
    .transform((v) => v.replace(/^@/, ''))
    .pipe(z.string().regex(/^[a-z0-9_]{5,32}$/, 'A Telegram username is 5 to 32 letters, digits or underscores'))
    .optional(),
  /** A live role key the creator holds every permission of */
  role: z.string().trim().min(2).max(40),
})
export type AdminCreateBody = z.infer<typeof adminCreateBody>

/** PUT /admin/v1/admins/:id/role */
export const adminRoleChangeBody = reasonBody.extend({ role: z.string().trim().min(2).max(40) })

/** One admin account as the Admins tab lists it */
export interface AdminAccountView {
  id: string
  name: string
  username: string | null
  email: string | null
  emailVerified: boolean
  role: AdminRole
  /** The role's name as it reads now; the key itself when the role has no live row */
  roleName: string
  status: 'active' | 'disabled'
  totpEnrolled: boolean
  telegramUsername: string | null
  telegramBound: boolean
  atRisk: boolean
  lastLoginAt: string | null
  createdAt: string
}

/* ============================================================================
 * Roles and permissions (spec 4.2, 8.4.5)
 * ========================================================================== */

export const PERMISSION_GROUPS = ['Overview', 'Raffles', 'Players', 'Money', 'Messages', 'Settings', 'Team and security'] as const
export type PermissionGroup = (typeof PERMISSION_GROUPS)[number]

export interface PermissionInfo {
  key: string
  label: string
  group: PermissionGroup
  /** One line for the role editor */
  description: string
  /** Only a super admin may put this permission on a role */
  superOnly?: boolean
}

/**
 * Every permission the admin API checks, in the order the role editor shows
 * them. The catalogue is code: a role (admin_roles) can only hold keys listed
 * here, and a stored key that is no longer here is ignored.
 */
export const PERMISSION_CATALOGUE = [
  { key: 'overview.read', label: 'See the overview', group: 'Overview', description: 'The Overview page: players, entries, open raffles, alerts.' },
  { key: 'analytics.read', label: 'See analytics', group: 'Overview', description: 'How players behave, money flows and player segments.' },

  { key: 'raffles.read', label: 'See raffles', group: 'Raffles', description: 'Every raffle, its prizes, entries and winners.' },
  { key: 'raffles.write', label: 'Create and run raffles', group: 'Raffles', description: 'Create, edit, publish, copy and archive raffles; upload photos; entry rules.' },
  { key: 'raffles.cancel.request', label: 'Ask to cancel a raffle', group: 'Raffles', description: 'Request a cancellation with refunds; a second admin approves it.' },
  { key: 'raffles.promo', label: 'Run a raffle at a loss', group: 'Raffles', description: 'Publish or draw a raffle below its cost; the loss is recorded as marketing.' },

  { key: 'users.read', label: 'See players', group: 'Players', description: 'Look players up and read their history.' },
  { key: 'users.suspend', label: 'Suspend players', group: 'Players', description: 'Suspend and reinstate a player.' },
  { key: 'users.tag', label: 'Tag players', group: 'Players', description: 'Put tags on players and take them off.' },
  { key: 'tags.manage', label: 'Manage tags', group: 'Players', description: 'Create, edit and archive the tags themselves.' },
  { key: 'users.adjust.request', label: 'Ask to credit or debit a player', group: 'Players', description: 'Request a balance correction; a second admin approves it.' },
  { key: 'users.referrer.assign', label: 'Set a referrer', group: 'Players', description: 'Attach a referrer to an account that has none.' },
  { key: 'users.claim_link', label: 'Make an account link', group: 'Players', description: 'Make a one-time link that lets a Telegram-era player set a password, when they cannot be reached another way.' },
  { key: 'users.delete', label: 'Delete a player', group: 'Players', description: 'Remove a player and all their data for good.' },

  { key: 'finance.read', label: 'See finance', group: 'Money', description: 'The finance report and the expense list.' },
  { key: 'finance.write', label: 'Record expenses', group: 'Money', description: 'Add and void expenses.' },
  { key: 'payments.read', label: 'See payments', group: 'Money', description: 'In-app payment orders and their state.' },
  { key: 'payments.manage', label: 'Resolve payments', group: 'Money', description: 'Re-check an order with Paystack; credit or mark refunded a flagged payment.' },
  { key: 'books.read', label: 'See the Books', group: 'Money', description: 'Accounts and entries for money outside the platform, and their export.' },
  { key: 'books.write', label: 'Write the Books', group: 'Money', description: 'Add accounts, money in, money out and transfers; void an entry.' },
  { key: 'vouchers.read', label: 'See vouchers', group: 'Money', description: 'Voucher batches; look a code up.' },
  { key: 'vouchers.write', label: 'Issue vouchers', group: 'Money', description: 'Ask for a batch, hand out its codes, void codes.' },
  { key: 'approvals.read', label: 'See approvals', group: 'Money', description: 'Requests waiting for a second admin, and past ones.' },
  { key: 'approvals.decide', label: 'Approve or reject', group: 'Money', description: "Decide another admin's request." },

  { key: 'messages.read', label: 'See messages', group: 'Messages', description: 'Announcements, the outbox and reminder settings.' },
  { key: 'messages.send', label: 'Send announcements', group: 'Messages', description: 'Send to players in the app, by Telegram, SMS or email.' },
  { key: 'engagement.write', label: 'Change reminders and rewards', group: 'Messages', description: 'Reminder timing, the come-back offer, streak rewards, transfer caps.' },

  { key: 'settings.read', label: 'See settings', group: 'Settings', description: 'Rate, sales options and limits.' },
  { key: 'settings.rate.request', label: 'Ask to change rate and sales', group: 'Settings', description: 'Request a new base price or sales options; a second admin approves it.' },
  { key: 'settings.limits.write', label: 'Change limits and the money guard', group: 'Settings', description: 'Entry limits and the money guard numbers.' },
  { key: 'features.read', label: 'See feature switches', group: 'Settings', description: 'Which features are on, and for whom.' },
  { key: 'features.manage', label: 'Change feature switches', group: 'Settings', description: 'Turn features on or off, for everyone or one player.' },
  { key: 'integrations.manage', label: 'Manage integrations', group: 'Settings', description: 'The Paystack, Termii and ZeptoMail keys and settings.', superOnly: true },
  { key: 'system.reset', label: 'Reset data', group: 'Settings', description: 'Clear players, raffles, finance or messages back to zero.' },

  { key: 'security.read', label: 'See security events', group: 'Team and security', description: 'Refused and suspicious requests.' },
  { key: 'audit.read', label: 'See the audit log', group: 'Team and security', description: 'Every admin action, and the check that the log is intact.' },
  { key: 'alerts.receive', label: 'Receive alerts', group: 'Team and security', description: 'Get alerts by email (flagged payments, provider failures) and acknowledge them.' },
  { key: 'admins.manage', label: 'Manage admins', group: 'Team and security', description: 'Add, disable and reset admin accounts; change their role.', superOnly: true },
  { key: 'roles.manage', label: 'Manage roles', group: 'Team and security', description: 'Create and edit roles and what they may do.', superOnly: true },
] as const satisfies readonly PermissionInfo[]

export type AdminPermission = (typeof PERMISSION_CATALOGUE)[number]['key']
export const ADMIN_PERMISSIONS = PERMISSION_CATALOGUE.map((p) => p.key) as readonly AdminPermission[]
/** Permissions only a super admin may put on a role (spec 8.4.5) */
export const SUPER_ONLY_PERMISSIONS: readonly AdminPermission[] = PERMISSION_CATALOGUE.filter((p) => 'superOnly' in p && p.superOnly).map((p) => p.key)

export function isAdminPermission(value: unknown): value is AdminPermission {
  return typeof value === 'string' && (ADMIN_PERMISSIONS as readonly string[]).includes(value)
}

/** The system role: always every permission, never edited, renamed or archived */
export const SUPER_ADMIN_ROLE = 'super_admin'

const READ: AdminPermission[] = ['overview.read', 'raffles.read', 'users.read', 'settings.read', 'approvals.read', 'security.read', 'audit.read', 'features.read', 'messages.read', 'vouchers.read']

/**
 * The five roles migration 0028 seeds into admin_roles, exactly as seeded
 * (a test compares the two). After that the database is the truth: these are
 * only the starting point.
 */
export const DEFAULT_ROLES: readonly { key: string; name: string; description: string; isSystem: boolean; permissions: readonly AdminPermission[] }[] = [
  {
    key: 'super_admin',
    name: 'Super admin',
    description: 'Everything, including admins, roles, integrations and resets. Cannot be edited.',
    isSystem: true,
    permissions: ADMIN_PERMISSIONS,
  },
  {
    key: 'raffle_manager',
    name: 'Raffle manager',
    description: 'Creates and runs raffles, tags players, reads analytics.',
    isSystem: false,
    permissions: [...READ, 'raffles.write', 'raffles.cancel.request', 'users.tag', 'analytics.read'],
  },
  {
    key: 'finance',
    name: 'Finance',
    description: 'Money: rate and sales requests, credits, approvals, the finance report, vouchers, payments and the Books.',
    isSystem: false,
    permissions: [...READ, 'settings.rate.request', 'users.adjust.request', 'approvals.decide', 'finance.read', 'finance.write', 'vouchers.write', 'analytics.read', 'payments.read', 'books.read', 'books.write', 'alerts.receive'],
  },
  { key: 'support', name: 'Support', description: 'Looks players up, suspends and reinstates them, tags them.', isSystem: false, permissions: [...READ, 'users.suspend', 'users.tag'] },
  { key: 'viewer', name: 'Viewer', description: 'Reads everything an admin may read; changes nothing.', isSystem: false, permissions: READ },
]

/** A role's key from its name: lower-case, a-z 0-9 and underscores ("Night shift" -> night_shift). Empty when nothing usable is left. */
export function roleKeyFromName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
}

const permissionList = z
  .array(z.string().max(60))
  .max(ADMIN_PERMISSIONS.length)
  .refine((list) => list.every(isAdminPermission), 'That is not a permission')
  .transform((list) => [...new Set(list)] as AdminPermission[])

/** POST /admin/v1/roles: the key is roleKeyFromName(name) and never changes afterwards */
export const roleBody = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Name the role (2 letters or more)')
    .max(40)
    .refine((v) => roleKeyFromName(v).length >= 2, 'Use some letters or digits in the name'),
  description: z.string().trim().max(200).default(''),
  permissions: permissionList,
})
/** PUT /admin/v1/roles/:key */
export const roleUpdateBody = roleBody
export type RoleBody = z.infer<typeof roleBody>

/** POST /admin/v1/roles/:key/archive (refused while an admin holds the role) */
export const roleArchiveBody = reasonBody

export interface AdminRoleView {
  key: string
  name: string
  description: string
  permissions: AdminPermission[]
  /** super_admin: every permission, not editable */
  isSystem: boolean
  archivedAt: string | null
  /** Admin accounts (active or disabled) holding it */
  members: number
  updatedAt: string
}

/** GET /admin/v1/roles */
export interface RolesResponse {
  roles: AdminRoleView[]
  catalogue: readonly PermissionInfo[]
  groups: readonly PermissionGroup[]
}

/* ============================================================================
 * Alerts (spec 3.7, 8.3.6)
 * ========================================================================== */

export const ADMIN_ALERT_KINDS = [
  /** Money arrived for an order and was not credited */
  'payment_flagged',
  'payment_refunded',
  'payment_disputed',
  /** A verified payment with one of our references and no order */
  'unmatched_payment',
  /** A day's limit on one-time codes by SMS was reached */
  'sms_daily_cap',
  /** A provider failed 5 sends in a row */
  'provider_failing',
  /** A stored provider key cannot be read with the server's ADMIN_DATA_KEY */
  'integration_unreadable',
  /** Two admins marked (or cleared) an account at risk */
  'admin_at_risk',
] as const
export type AdminAlertKind = (typeof ADMIN_ALERT_KINDS)[number]

export const ALERT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number]

export interface AdminAlert {
  id: string
  /** One of ADMIN_ALERT_KINDS (a newer server may send one this client does not know) */
  kind: string
  severity: AlertSeverity
  title: string
  body: string
  data: Record<string, unknown>
  createdAt: string
  acknowledgedAt: string | null
  /** The admin's name */
  acknowledgedBy: string | null
  ackNote: string | null
}

/** GET /admin/v1/alerts?state=open|all&cursor=&limit= */
export const alertsQuery = z.object({
  state: z.enum(['open', 'all']).default('open'),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
})
export type AlertsPage = Page<AdminAlert> & { open: number }

/** POST /admin/v1/alerts/:id/acknowledge */
export const alertAckBody = z.object({ note: z.string().trim().min(3, 'Say what was done about it').max(500) })

/* ============================================================================
 * Payments (spec section 2, 8.2.8, 8.2.11)
 * ========================================================================== */

/** GET /admin/v1/payments?status=&cursor=&limit= */
export const paymentsQuery = z.object({
  status: z.enum(TOPUP_ORDER_STATUSES).optional(),
  /** A reference, or a player handle */
  q: z.string().trim().max(254).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
})

export interface AdminPayment {
  id: string
  reference: string
  status: TopupOrderStatus
  method: TopupMethod
  userId: string
  username: string | null
  naira: number
  nairaPerRaffKobo: number
  baseRaffs: number
  bonusRaffs: number
  /** What was actually credited; null until it was */
  creditedRaffs: number | null
  createdAt: string
  payBy: string
  /** Paystack's time of payment */
  paidAt: string | null
  creditedAt: string | null
  flagReason: PaymentFlagReason | string | null
  flagDetail: string | null
  flaggedAt: string | null
  refundedAt: string | null
  disputedAt: string | null
}

/** GET /admin/v1/payments/:id */
export interface AdminPaymentDetail extends AdminPayment {
  /** How Paystack says it was paid: card, bank_transfer ... */
  paystackChannel: string | null
  paystackDomain: string | null
  paidNaira: number | null
  paidCurrency: string | null
  feesNaira: number | null
  lastCheckedAt: string | null
  lastVerifyStatus: string | null
  /** What settled it: webhook, status, reconcile, admin */
  settledVia: string | null
  /** Why the payment page could not be started, for a failed order */
  initError: string | null
  resolution: 'credit' | 'refunded' | null
  resolveReason: string | null
  resolvedBy: string | null
  resolvedAt: string | null
  /** Webhook events received for the reference, newest first */
  events: { event: string; receivedAt: string }[]
}

/** POST /admin/v1/payments/:id/resolve: only on a flagged order; a reason of 10 characters or more */
export const paymentResolveBody = z.object({
  action: z.enum(['credit', 'refunded']),
  reason: z.string().trim().min(10, 'Say why, in a sentence (10 characters or more)').max(500),
})
export type PaymentResolveBody = z.infer<typeof paymentResolveBody>

/** GET /admin/v1/payments/summary?from=&to= */
export const periodQuery = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
})
export interface PaymentsSummary {
  /** Paystack fees on in-app payments credited in the period; shown beside profit, never subtracted from it */
  paystackFeesNaira: number
  /** How many of those payments reported a fee */
  feesKnownFor: number
  /** Naira sitting in orders still flagged */
  flaggedNaira: number
  paidCount: number
  paidNaira: number
}

export { PAYMENT_FLAG_REASONS, TOPUP_METHODS, TOPUP_ORDER_STATUSES }

/* ============================================================================
 * The Books: money outside the platform (spec 4.3, 8.4.7)
 * ========================================================================== */

export const BOOK_ACCOUNT_KINDS = ['bank', 'cash', 'wallet', 'processor', 'other'] as const
export type BookAccountKind = (typeof BOOK_ACCOUNT_KINDS)[number]
export const BOOK_ACCOUNT_KIND_LABELS: Record<BookAccountKind, string> = {
  bank: 'Bank account',
  cash: 'Cash',
  wallet: 'Wallet',
  processor: 'Payment processor',
  other: 'Other',
}

export const BOOK_DIRECTIONS = ['in', 'out'] as const
export type BookDirection = (typeof BOOK_DIRECTIONS)[number]

export const BOOK_CATEGORIES = [
  'sales_settlement',
  'owner_funding',
  'prize_purchase',
  'delivery',
  'marketing',
  'fees',
  'salaries',
  'operations',
  'tax',
  'withdrawal',
  'transfer',
  'other',
] as const
export type BookCategory = (typeof BOOK_CATEGORIES)[number]
export const BOOK_CATEGORY_LABELS: Record<BookCategory, string> = {
  sales_settlement: 'Sales settlement',
  owner_funding: 'Owner funding',
  prize_purchase: 'Prize purchase',
  delivery: 'Delivery',
  marketing: 'Marketing',
  fees: 'Fees',
  salaries: 'Salaries',
  operations: 'Operations',
  tax: 'Tax',
  withdrawal: 'Withdrawal',
  transfer: 'Transfer between accounts',
  other: 'Other',
}
/** What POST /books/entries accepts: a transfer is only ever made by POST /books/transfers */
export const BOOK_ENTRY_CATEGORIES = BOOK_CATEGORIES.filter((c): c is Exclude<BookCategory, 'transfer'> => c !== 'transfer')

/** The largest single amount the Books take, in kobo (one trillion naira); also the database CHECK */
export const BOOK_MAX_KOBO = 100_000_000_000_000

/** The line that tells the Books apart from Finance > Expenses */
export const BOOKS_VS_EXPENSES = 'The Books record money in bank accounts, cash and wallets outside Raffle Win. Finance expenses are the costs counted in profit. Nothing here changes the Finance report.'

const kobo = z.number().int('Whole kobo only').min(1, 'Enter an amount').max(BOOK_MAX_KOBO)
/** A calendar day, YYYY-MM-DD (Lagos); the server refuses a day in the future */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-17')

/** POST /admin/v1/books/accounts */
export const bookAccountBody = z.object({
  name: z.string().trim().min(2, 'Name the account').max(60),
  kind: z.enum(BOOK_ACCOUNT_KINDS),
  /** May be negative (an overdraft); may change only while the account has no entries */
  openingBalanceKobo: z.number().int().min(-BOOK_MAX_KOBO).max(BOOK_MAX_KOBO).default(0),
  note: z.string().trim().max(300).default(''),
})
/** PUT /admin/v1/books/accounts/:id */
export const bookAccountUpdateBody = bookAccountBody
export type BookAccountBody = z.infer<typeof bookAccountBody>

/** POST /admin/v1/books/entries */
export const bookEntryBody = z.object({
  accountId: z.string().uuid(),
  direction: z.enum(BOOK_DIRECTIONS),
  amountKobo: kobo,
  category: z.enum(BOOK_ENTRY_CATEGORIES as [Exclude<BookCategory, 'transfer'>, ...Exclude<BookCategory, 'transfer'>[]]),
  occurredOn: day,
  counterparty: z.string().trim().max(120).optional(),
  note: z.string().trim().min(3, 'Say what it was for').max(300),
  /** The bank's or the processor's own reference */
  reference: z.string().trim().max(120).optional(),
  raffleId: z.string().uuid().optional(),
  /** One per press of Save: a retry with the same key returns the same entry */
  idempotencyKey: z.string().uuid(),
})
export type BookEntryBody = z.infer<typeof bookEntryBody>

/** POST /admin/v1/books/transfers: both legs are written (and later voided) together */
export const bookTransferBody = z
  .object({
    fromAccountId: z.string().uuid(),
    toAccountId: z.string().uuid(),
    amountKobo: kobo,
    occurredOn: day,
    note: z.string().trim().min(3, 'Say what it was for').max(300),
    idempotencyKey: z.string().uuid(),
  })
  .refine((b) => b.fromAccountId !== b.toAccountId, { message: 'Choose two different accounts', path: ['toAccountId'] })
export type BookTransferBody = z.infer<typeof bookTransferBody>

/** POST /admin/v1/books/entries/:id/void (a transfer leg voids its pair too) */
export const bookVoidBody = z.object({ reason: z.string().trim().min(5, 'Say why, in a few words').max(300) })

/** GET /admin/v1/books/entries?account=&from=&to=&direction=&category=&cursor=&limit= */
export const bookEntriesQuery = z.object({
  account: z.string().uuid().optional(),
  from: day.optional(),
  to: day.optional(),
  direction: z.enum(BOOK_DIRECTIONS).optional(),
  category: z.enum(BOOK_CATEGORIES).optional(),
  /** Voided entries are listed too unless this is 'live' */
  show: z.enum(['all', 'live']).default('all'),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

/** GET /admin/v1/books/summary?from=&to= and /books/export.csv?from=&to= */
export const bookPeriodQuery = z.object({ from: day.optional(), to: day.optional() })

export interface BookAccount {
  id: string
  name: string
  kind: BookAccountKind
  currency: 'NGN'
  openingBalanceKobo: number
  /** Entries that are not voided */
  inKobo: number
  outKobo: number
  /** opening + in - out */
  balanceKobo: number
  /** Entries on the account, voided ones included; the opening balance is locked once this is above 0 */
  entries: number
  note: string
  archivedAt: string | null
  createdAt: string
}

export interface BookEntry {
  id: string
  accountId: string
  accountName: string
  direction: BookDirection
  amountKobo: number
  category: BookCategory
  /** YYYY-MM-DD */
  occurredOn: string
  counterparty: string | null
  note: string
  reference: string | null
  raffleId: string | null
  /** The raffle's prize name while the raffle still exists */
  raffleName: string | null
  transferGroupId: string | null
  createdBy: string
  createdAt: string
  voidedAt: string | null
  voidedBy: string | null
  voidReason: string | null
}

/**
 * GET /admin/v1/books/summary. Totals leave transfers out (they move money,
 * they do not make or spend it) and count no voided entry. sales_settlement
 * is in the totals and also on its own line, because Finance already counts
 * that money as "Cash received": no Books figure is ever added to Finance.
 */
export interface BooksSummary {
  period: { from: string | null; to: string | null }
  inKobo: number
  outKobo: number
  netKobo: number
  /** Money in from sales settlements, already counted in Cash received */
  salesSettlementKobo: number
  /** Moved between accounts in the period (one leg counted) */
  transfersKobo: number
  byCategory: { category: BookCategory; inKobo: number; outKobo: number }[]
  byAccount: { accountId: string; name: string; kind: BookAccountKind; inKobo: number; outKobo: number; balanceKobo: number }[]
}

/* ============================================================================
 * Players without Telegram (spec 8.4.6)
 * ========================================================================== */

/**
 * A player handle in any admin route or form: the player id (uuid), a
 * username (with or without @), a phone (+234... or 0...), an email, or a
 * Telegram id. The client always sends the id when it has one.
 */
export const playerHandle = z.string().trim().min(2).max(254)

/** GET /admin/v1/users?filter= additions */
export const PLAYER_FILTERS = ['holds_raffs', 'unclaimed'] as const
export type PlayerFilter = (typeof PLAYER_FILTERS)[number]
export const PLAYER_FILTER_LABELS: Record<PlayerFilter, string> = { holds_raffs: 'Holds Raffs', unclaimed: 'Not claimed yet' }

/** POST /admin/v1/users/:id/claim-link (permission users.claim_link): a reason is required */
export const claimLinkBody = reasonBody
/** The link is returned this once and stored nowhere */
export interface ClaimLinkResult {
  link: string
  expiresAt: string
}
