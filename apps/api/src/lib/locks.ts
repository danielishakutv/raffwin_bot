/**
 * Every transaction-scoped advisory lock key in one place. Keys already used
 * before the web platform are listed so a new one never collides with them;
 * new keys take the 7273xx and 7274xx ranges.
 *
 * Two forms exist and PostgreSQL keeps them apart: pg_advisory_xact_lock(key)
 * with one bigint, and pg_advisory_xact_lock(space, hashtext(name)) with two
 * ints, where `space` names a family of locks (one per feature key, username...).
 */
export const LOCK_KEYS = {
  /* In use before the web platform (where they are defined) */
  audit: 727_001, // admin/audit.ts, one bigint: the audit chain head
  outboxSender: 727_101, // services/worker.ts, one bigint
  scheduler: 727_102, // services/worker.ts, one bigint
  draws: 727_103, // services/worker.ts, one bigint
  featuresSpace: 727_201, // admin/features-admin.ts, space + hashtext(feature key)
  adminWebLoginSpace: 727_210, // admin/web-login.ts, space + hashtext(ip or username)

  /* Web platform (spec 8) */
  /** Payment reconciliation pass: one process at a time (one bigint) */
  paymentReconcile: 727_301,
  /** Admin alerts delivery pass */
  alertsDeliver: 727_302,
  /** Outbound messages (SMS, email) sender pass */
  outboundSender: 727_303,
  /** Inbox fan-out of broadcasts to the in-app channel */
  inboxFanOut: 727_304,
  /** Sign-up, reset and contact codes: space + hashtext(destination), so two requests cannot both pass the per-destination cap */
  codeDestinationSpace: 727_305,
  /** Sign-in failures: space + hashtext(identifier), for the per-account lock (LOGIN_LOCK) */
  loginSpace: 727_306,
  /** Book transfers between two accounts (both entries together) */
  bookTransfer: 727_401,
  /** Role changes and the "one super admin must remain" check (one bigint) */
  adminRoles: 727_402,
  /** Password and authenticator checks behind an admin session (/me/*): space + hashtext(admin id) */
  adminSecretChecksSpace: 727_403,
} as const

export type LockKey = (typeof LOCK_KEYS)[keyof typeof LOCK_KEYS]
