/**
 * Typed calls for the admin routes the web platform added (docs/WEB-APP-SPEC.md
 * 3.5, 3.7, 4, 8.2.11, 8.4). Bodies and answers are the shared contract in
 * @raffwin/shared/admin-web and @raffwin/shared/messaging; every call goes
 * through adminCall, so a 401 locks the admin and errors carry the server's
 * own sentence. Reads that poll use useLoad with the paths in PATHS.
 */
import type { Page } from '@raffwin/shared'
import type { AdminMe, AdminUserDetail } from '@raffwin/shared/admin-types'
import type { BroadcastBody } from '@raffwin/shared/admin-schemas'
import type {
  AdminAccountView,
  AdminAlert,
  AdminEmailChallenge,
  AdminPaymentDetail,
  AdminRoleView,
  BookAccount,
  BookAccountBody,
  BookEntry,
  BookEntryBody,
  BookTransferBody,
  ClaimLinkResult,
  PaymentResolveBody,
  RoleBody,
  TotpConfirmed,
  TotpStart,
} from '@raffwin/shared/admin-web'
import type { BroadcastPreview, IntegrationKey, IntegrationPutBody, IntegrationTestResult, IntegrationView } from '@raffwin/shared/messaging'
import { adminCall, adminDownload } from './adminSession'

/** Query strings: empty values are left out */
export function qs(params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
  const s = q.toString()
  return s ? `?${s}` : ''
}

/** GET paths for useLoad / usePaged */
export const PATHS = {
  integrations: '/integrations',
  roles: '/roles',
  admins: '/admins',
  alerts: (state: 'open' | 'all') => `/alerts${qs({ state, limit: 30 })}`,
  payments: (status: string, q: string) => `/payments${qs({ status, q })}`,
  payment: (id: string) => `/payments/${id}`,
  paymentsSummary: (from?: string, to?: string) => `/payments/summary${qs({ from, to })}`,
  bookAccounts: '/books/accounts',
  bookEntries: (f: { account?: string; from?: string; to?: string; direction?: string; category?: string; show?: string }) => `/books/entries${qs(f)}`,
  booksSummary: (from?: string, to?: string) => `/books/summary${qs({ from, to })}`,
} as const

/* My account ------------------------------------------------------------------------ */

export const me = {
  get: () => adminCall<AdminMe>('GET', '/me'),
  /** Needs the current password; answers the secret to enrol, not active until confirmed */
  totpStart: (password: string) => adminCall<TotpStart>('POST', '/me/totp/start', { password }),
  /** The ten recovery codes come back this once */
  totpConfirm: (code: string) => adminCall<TotpConfirmed>('POST', '/me/totp/confirm', { code }),
  totpDisable: (password: string, code: string) => adminCall<AdminMe>('POST', '/me/totp/disable', { password, code }),
  /** "Not now" on the protect card; the third is the last */
  totpDismiss: () => adminCall<AdminMe>('POST', '/me/totp/dismiss'),
  emailStart: (email: string, password: string) => adminCall<AdminEmailChallenge>('POST', '/me/email/start', { email, password }),
  emailVerify: (challengeId: string, code: string) => adminCall<AdminMe>('POST', '/me/email/verify', { challengeId, code }),
}

/* Roles and admins ------------------------------------------------------------------ */

export const roles = {
  create: (body: RoleBody) => adminCall<AdminRoleView>('POST', '/roles', body),
  update: (key: string, body: RoleBody) => adminCall<AdminRoleView>('PUT', `/roles/${encodeURIComponent(key)}`, body),
  archive: (key: string, reason: string) => adminCall<AdminRoleView>('POST', `/roles/${encodeURIComponent(key)}/archive`, { reason }),
  assign: (adminId: string, role: string, reason: string) => adminCall<AdminAccountView>('PUT', `/admins/${adminId}/role`, { role, reason }),
}

/* Integrations ---------------------------------------------------------------------- */

export const integrations = {
  save: (key: IntegrationKey, body: IntegrationPutBody) => adminCall<IntegrationView>('PUT', `/integrations/${key}`, body),
  test: (key: IntegrationKey, to?: string) => adminCall<IntegrationTestResult>('POST', `/integrations/${key}/test`, to ? { to } : {}),
}

/* Alerts ------------------------------------------------------------------------------ */

export const alerts = {
  acknowledge: (id: string, note: string) => adminCall<AdminAlert>('POST', `/alerts/${id}/acknowledge`, { note }),
}

/* Payments --------------------------------------------------------------------------- */

export const payments = {
  recheck: (id: string) => adminCall<{ outcome: string; message: string; payment: AdminPaymentDetail }>('POST', `/payments/${id}/recheck`),
  resolve: (id: string, body: PaymentResolveBody) => adminCall<AdminPaymentDetail>('POST', `/payments/${id}/resolve`, body),
}

/* Books -------------------------------------------------------------------------------- */

export const books = {
  createAccount: (body: BookAccountBody) => adminCall<BookAccount>('POST', '/books/accounts', body),
  updateAccount: (id: string, body: BookAccountBody) => adminCall<BookAccount>('PUT', `/books/accounts/${id}`, body),
  archiveAccount: (id: string) => adminCall<BookAccount>('POST', `/books/accounts/${id}/archive`),
  entries: (path: string) => adminCall<Page<BookEntry>>('GET', path),
  addEntry: (body: BookEntryBody) => adminCall<BookEntry>('POST', '/books/entries', body),
  transfer: (body: BookTransferBody) => adminCall<{ entries: BookEntry[] }>('POST', '/books/transfers', body),
  voidEntry: (id: string, reason: string) => adminCall<{ entries: BookEntry[] }>('POST', `/books/entries/${id}/void`, { reason }),
  exportCsv: (from?: string, to?: string) => adminDownload(`/books/export.csv${qs({ from, to })}`, `books${from ? `-from-${from}` : ''}${to ? `-to-${to}` : ''}.csv`),
}

/* Messages ------------------------------------------------------------------------------- */

export const broadcasts = {
  preview: (body: BroadcastBody) => adminCall<BroadcastPreview>('POST', '/broadcasts/preview', body),
}

/* Players ---------------------------------------------------------------------------------- */

export const players = {
  claimLink: (userId: string, reason: string) => adminCall<ClaimLinkResult>('POST', `/users/${userId}/claim-link`, { reason }),
  exportCsv: (q: string, filter: string, tag: string) => adminDownload(`/users/export.csv${qs({ q, filter, tag })}`, `players${filter ? `-${filter}` : ''}.csv`),
  detail: (id: string) => adminCall<AdminUserDetail>('GET', `/users/${id}`),
}
