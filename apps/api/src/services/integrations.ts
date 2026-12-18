/**
 * Provider keys and settings (spec 3.2 and 8.3): Paystack, Termii, ZeptoMail.
 *
 * One `integrations` row per provider (seeded by migration 0028). Secrets are
 * kept as one AES-256-GCM blob (lib/admin-crypto.ts, ADMIN_DATA_KEY) holding a
 * JSON object { <secret name>: value }; secret_hints keeps the last 4
 * characters of each so the admin can tell which key is stored. No route ever
 * returns a secret.
 *
 * Readers (getPaystack, getTermii, getZeptoMail) go through a 30 s cache per
 * database handle, so saving a key takes effect without a restart, and they
 * never throw: a missing ADMIN_DATA_KEY, a secret that cannot be decrypted, a
 * provider switched off or with incomplete settings all read as null ("not
 * configured"). An unreadable secret also raises the admin alert
 * integration_unreadable, once per provider per Lagos day.
 */
import { eq, sql } from 'drizzle-orm'
import {
  INTEGRATION_CONFIG,
  INTEGRATION_KEYS,
  INTEGRATION_SECRETS,
  PAYSTACK_WEBHOOK_NOTE,
  ZEPTOMAIL_TOKEN_PREFIX,
  paystackKeyMode,
  paystackKeyProblem,
  type IntegrationConfigs,
  type IntegrationKey,
  type IntegrationPutBody,
  type IntegrationStatus,
  type IntegrationView,
  type IntegrationsResponse,
  type PaystackConfig,
  type TermiiConfig,
  type ZeptoMailConfig,
} from '@raffwin/shared/messaging'
import { appendAudit } from '../admin/audit'
import type { AppContext, RequestMeta } from '../context'
import type { Db } from '../db/client'
import { integrations, type IntegrationRow } from '../db/schema'
import { decrypt, encrypt, parseDataKey } from '../lib/admin-crypto'
import { HttpError } from '../lib/http-error'
import { recordSecurityEvent } from '../lib/security-events'
import { raiseAdminAlert } from './admin-alerts'

export { PAYSTACK_WEBHOOK_NOTE }

/** How long a read is reused; a save on this process clears it at once */
export const INTEGRATIONS_CACHE_MS = 30_000

/** Sends that fail in a row before the provider_failing alert */
export const FAILURES_BEFORE_ALERT = 5

/* What readers get ------------------------------------------------------------------- */

export interface PaystackSettings extends PaystackConfig {
  secretKey: string
  mode: 'live' | 'test'
}
export interface TermiiSettings extends TermiiConfig {
  apiKey: string
}
export interface ZeptoMailSettings extends ZeptoMailConfig {
  /** Without the "Zoho-enczapikey " prefix; the client adds it */
  token: string
}

/** One provider as read from its row: settings with defaults, secrets decrypted (or why not) */
interface Resolved<K extends IntegrationKey = IntegrationKey> {
  row: IntegrationRow
  config: IntegrationConfigs[K]
  /** Decrypted secrets; empty when none stored or unreadable */
  secrets: Record<string, string>
  /** Why sends cannot use it; null when they can */
  problem: string | null
}

type Snapshot = { [K in IntegrationKey]: Resolved<K> } & { keyMissing: boolean }

const cache = new WeakMap<Db, { at: number; value: Promise<Snapshot> }>()

/** Forgets the cached read for this database (called after every save and test) */
export function invalidateIntegrations(ctx: Pick<AppContext, 'db'>): void {
  cache.delete(ctx.db)
}

/** The key bytes; null when unset or not 32 bytes of base64url (config.ts checks only the length) */
function dataKey(ctx: Pick<AppContext, 'config'>): Buffer | null {
  const raw = ctx.config.ADMIN_DATA_KEY
  if (!raw) return null
  try {
    return parseDataKey(raw)
  } catch (error) {
    // Reported as keyMissing; the readers then treat every provider as not configured
    if (error instanceof Error) return null
    throw error
  }
}

type Env = 'development' | 'test' | 'staging' | 'production'

function parseConfig<K extends IntegrationKey>(key: K, stored: Record<string, unknown>): IntegrationConfigs[K] | null {
  const parsed = INTEGRATION_CONFIG[key].safeParse(stored)
  return parsed.success ? (parsed.data as IntegrationConfigs[K]) : null
}

/** Why a provider cannot be used, from its settings and decrypted secrets; null when it can */
function problemOf<K extends IntegrationKey>(key: K, config: IntegrationConfigs[K] | null, secrets: Record<string, string>, env: Env): string | null {
  if (!config) return 'Its saved settings are not valid. Open it and save again.'
  switch (key) {
    case 'paystack': {
      const secretKey = secrets.secretKey
      if (!secretKey) return 'No secret key is saved.'
      return paystackKeyProblem(secretKey, env)
    }
    case 'termii':
      return secrets.apiKey ? null : 'No API key is saved.'
    case 'zeptomail': {
      if (!secrets.token) return 'No Send Mail token is saved.'
      const c = config as ZeptoMailConfig
      return c.fromAddress ? null : 'No From address is saved.'
    }
    default:
      return 'Unknown provider.'
  }
}

async function resolveAll(ctx: Pick<AppContext, 'db' | 'config' | 'log' | 'now'>): Promise<Snapshot> {
  const rows = await ctx.db.select().from(integrations)
  const key = dataKey(ctx)
  const env = ctx.config.NODE_ENV as Env
  const out: Partial<Record<IntegrationKey, Resolved>> = {}
  for (const k of INTEGRATION_KEYS) {
    // Seeded by 0028; a missing row reads as an empty, switched-off one
    const row: IntegrationRow = rows.find((r) => r.key === k) ?? emptyRow(k)
    const config = parseConfig(k, row.config)
    let secrets: Record<string, string> = {}
    let unreadable = false
    if (row.secretsEnc && key) {
      try {
        secrets = parseSecrets(decrypt(row.secretsEnc, key))
      } catch (error) {
        // A wrong or rotated ADMIN_DATA_KEY (or a damaged value): not configured, never a crash
        unreadable = true
        ctx.log.error({ err: error, integration: k }, 'integration secret could not be decrypted with ADMIN_DATA_KEY')
      }
    }
    let problem: string | null
    if (!row.secretsEnc) problem = problemOf(k, config, {}, env)
    else if (!key) problem = 'ADMIN_DATA_KEY is not set on the server, so the saved key cannot be read.'
    else if (unreadable) problem = 'The saved key cannot be read with the server\'s ADMIN_DATA_KEY. Save it again.'
    else problem = problemOf(k, config, secrets, env)
    if (!problem && !row.enabled) problem = 'It is switched off.'
    out[k] = { row, config: config ?? (INTEGRATION_CONFIG[k].parse({}) as IntegrationConfigs[typeof k]), secrets, problem }
    if (unreadable) await alertUnreadable(ctx, k)
  }
  return { ...(out as { [K in IntegrationKey]: Resolved<K> }), keyMissing: key === null }
}

function emptyRow(key: IntegrationKey): IntegrationRow {
  const epoch = new Date(0)
  return {
    key,
    config: {},
    secretsEnc: null,
    secretHints: {},
    enabled: false,
    lastTestAt: null,
    lastTestOk: null,
    lastTestMessage: null,
    consecutiveFailures: 0,
    lastFailureAt: null,
    lastFailureMessage: null,
    lastSuccessAt: null,
    updatedByAdminId: null,
    createdAt: epoch,
    updatedAt: epoch,
  }
}

function parseSecrets(plain: string): Record<string, string> {
  const value: unknown = JSON.parse(plain)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('integration secrets are not an object')
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) if (typeof v === 'string' && v) out[k] = v
  return out
}

/** Lagos calendar day, for once-a-day alert keys */
function lagosDay(nowMs: number): string {
  return new Date(nowMs + 3_600_000).toISOString().slice(0, 10)
}

async function alertUnreadable(ctx: Pick<AppContext, 'db' | 'log' | 'now'>, key: IntegrationKey): Promise<void> {
  try {
    await raiseAdminAlert(ctx.db, {
      kind: 'integration_unreadable',
      severity: 'high',
      title: `The saved ${key} key cannot be read`,
      body: `The server's ADMIN_DATA_KEY does not open the saved ${key} key, so it is treated as not set up. Open Settings > Integrations and save the key again.`,
      data: { integration: key },
      dedupeKey: `integration_unreadable:${key}:${lagosDay(ctx.now())}`,
    })
  } catch (error) {
    // The reader must not fail because the alert could not be stored; the log line carries it
    ctx.log.error({ err: error, integration: key }, 'could not raise the integration_unreadable alert')
  }
}

async function snapshot(ctx: Pick<AppContext, 'db' | 'config' | 'log' | 'now'>): Promise<Snapshot> {
  const hit = cache.get(ctx.db)
  const now = Date.now()
  if (hit && now - hit.at < INTEGRATIONS_CACHE_MS) return hit.value
  const value = resolveAll(ctx)
  cache.set(ctx.db, { at: now, value })
  // A failed read is not kept: the next caller tries again
  value.catch((error: unknown) => {
    if (cache.get(ctx.db)?.value === value) cache.delete(ctx.db)
    ctx.log.error({ err: error }, 'integrations could not be read')
  })
  return value
}

/** Reads one provider; null on any failure to read, so senders treat it as not configured */
async function usable<K extends IntegrationKey>(ctx: Pick<AppContext, 'db' | 'config' | 'log' | 'now'>, key: K): Promise<Resolved<K> | null> {
  try {
    const s = await snapshot(ctx)
    const r = s[key] as Resolved<K>
    return r.problem ? null : r
  } catch (error) {
    ctx.log.error({ err: error, integration: key }, 'integration read failed; treated as not configured')
    return null
  }
}

/** Paystack, when enabled with a key allowed in this environment; otherwise null */
export async function getPaystack(ctx: Pick<AppContext, 'db' | 'config' | 'log' | 'now'>): Promise<PaystackSettings | null> {
  const r = await usable(ctx, 'paystack')
  const secretKey = r?.secrets.secretKey
  const mode = secretKey ? paystackKeyMode(secretKey) : null
  if (!r || !secretKey || !mode) return null
  return { ...r.config, secretKey, mode }
}

/** Termii, when enabled with an API key; otherwise null */
export async function getTermii(ctx: Pick<AppContext, 'db' | 'config' | 'log' | 'now'>): Promise<TermiiSettings | null> {
  const r = await usable(ctx, 'termii')
  const apiKey = r?.secrets.apiKey
  if (!r || !apiKey) return null
  return { ...r.config, apiKey }
}

/** ZeptoMail, when enabled with a token and a From address; otherwise null */
export async function getZeptoMail(ctx: Pick<AppContext, 'db' | 'config' | 'log' | 'now'>): Promise<ZeptoMailSettings | null> {
  const r = await usable(ctx, 'zeptomail')
  const token = r?.secrets.token
  if (!r || !token || !r.config.fromAddress) return null
  return { ...r.config, token }
}

/* The admin view --------------------------------------------------------------------- */

function statusOf(row: IntegrationRow): IntegrationStatus {
  if (!row.secretsEnc) return 'not_set'
  if (row.lastTestAt === null || row.lastTestOk === null) return 'set'
  return row.lastTestOk ? 'working' : 'failing'
}

function toView<K extends IntegrationKey>(key: K, r: Resolved<K>): IntegrationView {
  const hints = r.row.secretHints
  const names = INTEGRATION_SECRETS[key] as readonly string[]
  return {
    key,
    enabled: r.row.enabled,
    config: { ...r.config },
    secrets: Object.fromEntries(names.map((n) => [n, { set: Boolean(r.row.secretsEnc) && n in hints, hint: hints[n] || null }])),
    lastTest:
      r.row.lastTestAt && r.row.lastTestOk !== null
        ? { at: r.row.lastTestAt.toISOString(), ok: r.row.lastTestOk, message: r.row.lastTestMessage ?? '' }
        : null,
    status: statusOf(r.row),
    usable: r.problem === null,
    problem: r.problem,
    // Stored beside the hints at save time (the key itself is never decrypted for the view)
    mode: key === 'paystack' && 'secretKey' in hints ? (hints.mode === 'live' || hints.mode === 'test' ? hints.mode : null) : null,
  }
}

/** GET /admin/v1/integrations. Always read fresh: the admin just saved, or is about to. */
export async function listIntegrations(ctx: AppContext): Promise<IntegrationsResponse> {
  invalidateIntegrations(ctx)
  const s = await snapshot(ctx)
  const base = ctx.config.PUBLIC_APP_URL?.replace(/\/+$/, '')
  return {
    keyMissing: s.keyMissing,
    items: INTEGRATION_KEYS.map((k) => toView(k, s[k] as Resolved)),
    paystackWebhookUrl: base ? `${base}/api/paystack/webhook` : null,
  }
}

/** The last 4 characters, for "ends in ...". A value of 8 characters or fewer shows none of it. */
export function secretHint(value: string): string {
  return value.length > 8 ? value.slice(-4) : ''
}

/** URL-like settings: changing one sends the stored secret somewhere new, so the secret must come again (spec 8.3.4) */
const DESTINATION_FIELDS: Record<IntegrationKey, readonly string[]> = {
  paystack: [],
  termii: ['baseUrl'],
  zeptomail: ['host'],
}

function cleanSecret(key: IntegrationKey, name: string, value: string): string {
  const v = value.trim()
  if (key === 'zeptomail' && name === 'token' && v.toLowerCase().startsWith(ZEPTOMAIL_TOKEN_PREFIX.toLowerCase())) {
    return v.slice(ZEPTOMAIL_TOKEN_PREFIX.length).trim()
  }
  return v
}

/**
 * PUT /admin/v1/integrations/:key (the route checks integrations.manage).
 * Merges the change into what is stored, validates the result, encrypts the
 * secrets and records the change: an audit row naming the changed FIELDS only
 * (never a value) and a high-severity security event.
 *
 * Refuses: no ADMIN_DATA_KEY (NOT_READY 409), a stored secret that cannot be
 * read while some secrets are kept (NOT_READY), settings that do not
 * validate, a Paystack key not allowed in this environment, enabling a
 * provider that is not complete (INVALID_INPUT).
 */
export async function saveIntegration(ctx: AppContext, adminId: string, key: IntegrationKey, body: IntegrationPutBody, meta: RequestMeta): Promise<IntegrationView> {
  const dk = dataKey(ctx)
  if (!dk) throw new HttpError('NOT_READY', 'Add ADMIN_DATA_KEY to the server settings first.')
  const env = ctx.config.NODE_ENV as Env
  const names = INTEGRATION_SECRETS[key] as readonly string[]

  const changed = await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(integrations).where(eq(integrations.key, key)).for('update')
    if (!row) throw new Error(`integrations row ${key} is missing (migration 0028 seeds it)`)

    // Settings: stored, then the change, checked as a whole
    const storedConfig = parseConfig(key, row.config) ?? INTEGRATION_CONFIG[key].parse({})
    const mergedInput = { ...storedConfig, ...(body.config ?? {}) }
    const parsed = INTEGRATION_CONFIG[key].safeParse(mergedInput)
    if (!parsed.success) {
      const fields: Record<string, string> = {}
      for (const issue of parsed.error.issues) fields[`config.${issue.path.join('.')}`] = issue.message
      throw new HttpError('INVALID_INPUT', Object.values(fields)[0] ?? 'Check the settings.', fields)
    }
    const config = parsed.data as Record<string, unknown>
    const configChanged = Object.keys(config).filter((f) => JSON.stringify(config[f]) !== JSON.stringify((storedConfig as Record<string, unknown>)[f]))

    // Secrets: stored ones kept unless replaced ('' = keep) or cleared (null)
    for (const n of Object.keys(body.secrets ?? {})) {
      if (!names.includes(n)) throw new HttpError('INVALID_INPUT', `Unknown secret "${n}".`, { [`secrets.${n}`]: 'Unknown' })
    }
    let stored: Record<string, string> = {}
    if (row.secretsEnc) {
      try {
        stored = parseSecrets(decrypt(row.secretsEnc, dk))
      } catch (error) {
        // Unreadable: only a save that gives every secret again can replace it
        const all = names.every((n) => typeof body.secrets?.[n] === 'string' && body.secrets[n] !== '')
        if (!all) throw new HttpError('NOT_READY', 'The saved key cannot be read with this server\'s ADMIN_DATA_KEY. Enter the key again to replace it.')
        ctx.log.warn({ err: error, integration: key }, 'replacing an unreadable integration secret')
      }
    }
    const secrets: Record<string, string> = { ...stored }
    const secretsChanged: string[] = []
    for (const n of names) {
      const given = body.secrets?.[n]
      if (given === undefined || given === '') continue
      if (given === null) {
        if (n in secrets) secretsChanged.push(n)
        delete secrets[n]
        continue
      }
      const clean = cleanSecret(key, n, given)
      if (!clean) continue
      if (secrets[n] !== clean) secretsChanged.push(n)
      secrets[n] = clean
    }
    // A new destination without the secret again: the stored secret is cleared, never sent to the new address
    const destinationMoved = DESTINATION_FIELDS[key].some((f) => configChanged.includes(f))
    if (destinationMoved) {
      for (const n of names) {
        const given = body.secrets?.[n]
        if ((given === undefined || given === '') && n in secrets) {
          delete secrets[n]
          secretsChanged.push(n)
        }
      }
    }
    if (key === 'paystack' && secrets.secretKey && secretsChanged.includes('secretKey')) {
      const wrong = paystackKeyProblem(secrets.secretKey, env)
      if (wrong) throw new HttpError('INVALID_INPUT', wrong, { 'secrets.secretKey': wrong })
    }

    const enabled = body.enabled ?? row.enabled
    if (enabled) {
      const problem = problemOf(key, config as IntegrationConfigs[typeof key], secrets, env)
      if (problem) throw new HttpError('INVALID_INPUT', `It cannot be switched on yet: ${problem}`, { enabled: problem })
    }

    const hasSecrets = Object.keys(secrets).length > 0
    const hints: Record<string, string> = {}
    // '' for a value too short to show any of; the key's presence says it is set
    for (const [n, v] of Object.entries(secrets)) hints[n] = secretHint(v)
    if (key === 'paystack' && secrets.secretKey) {
      const mode = paystackKeyMode(secrets.secretKey)
      if (mode) hints.mode = mode
    }
    const fields = [...configChanged.map((f) => `config.${f}`), ...[...new Set(secretsChanged)].map((n) => `secrets.${n}`), ...(enabled !== row.enabled ? ['enabled'] : [])]
    if (fields.length === 0) return fields

    await tx
      .update(integrations)
      .set({
        config,
        secretsEnc: hasSecrets ? (secretsChanged.length ? encrypt(JSON.stringify(secrets), dk) : row.secretsEnc) : null,
        secretHints: hasSecrets ? hints : {},
        enabled,
        // A new key or address has not been tested yet
        ...(secretsChanged.length || destinationMoved ? { lastTestAt: null, lastTestOk: null, lastTestMessage: null, consecutiveFailures: 0 } : {}),
        updatedByAdminId: adminId,
        updatedAt: sql`now()`,
      })
      .where(eq(integrations.key, key))
    await appendAudit(tx, {
      adminId,
      action: 'integration.update',
      targetType: 'integration',
      targetId: key,
      // Names only, never a value (spec 3.2)
      after: { fields },
      ipHash: meta.ipHash,
    })
    return fields
  })
  invalidateIntegrations(ctx)
  if (changed.length) {
    await recordSecurityEvent(ctx.db, ctx.log, {
      severity: 'high',
      category: 'admin',
      kind: 'integration_updated',
      ipHash: meta.ipHash,
      route: meta.route,
      requestId: meta.requestId,
      details: { adminId, integration: key, fields: changed },
    })
  }
  const s = await snapshot(ctx)
  return toView(key, s[key] as Resolved)
}

/** Records a "Send test" result (the admin's button); clears the cache so the view shows it */
export async function recordIntegrationTest(ctx: AppContext, key: IntegrationKey, ok: boolean, message: string): Promise<void> {
  await ctx.db
    .update(integrations)
    .set({ lastTestAt: new Date(ctx.now()), lastTestOk: ok, lastTestMessage: message.slice(0, 300) })
    .where(eq(integrations.key, key))
  invalidateIntegrations(ctx)
}

/**
 * Records a real send through a provider. A success resets the failure count;
 * the FAILURES_BEFORE_ALERT-th failure in a row raises provider_failing (once
 * per provider per Lagos day). 'not_configured' is not a provider failure and
 * is not counted. Never throws: a send must not fail because its bookkeeping did.
 */
export async function recordProviderOutcome(
  ctx: Pick<AppContext, 'db' | 'log' | 'now'>,
  key: IntegrationKey,
  outcome: { ok: true } | { ok: false; kind: string; message: string },
): Promise<void> {
  try {
    const now = new Date(ctx.now())
    if (outcome.ok) {
      await ctx.db
        .update(integrations)
        .set({ consecutiveFailures: 0, lastSuccessAt: now })
        .where(eq(integrations.key, key))
      return
    }
    if (outcome.kind === 'not_configured') return
    const [row] = await ctx.db
      .update(integrations)
      .set({ consecutiveFailures: sql`${integrations.consecutiveFailures} + 1`, lastFailureAt: now, lastFailureMessage: outcome.message.slice(0, 300) })
      .where(eq(integrations.key, key))
      .returning({ failures: integrations.consecutiveFailures })
    if (row && row.failures >= FAILURES_BEFORE_ALERT) {
      await raiseAdminAlert(ctx.db, {
        kind: 'provider_failing',
        severity: 'high',
        title: `${key} has failed ${row.failures} sends in a row`,
        body: `The last error was: ${outcome.message.slice(0, 200)}. Check Settings > Integrations and press Send test.`,
        data: { integration: key, failures: row.failures, kind: outcome.kind },
        dedupeKey: `provider_failing:${key}:${lagosDay(ctx.now())}`,
      })
    }
  } catch (error) {
    ctx.log.error({ err: error, integration: key }, 'could not record the provider outcome')
  }
}
