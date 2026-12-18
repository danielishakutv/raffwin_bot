/**
 * Helpers for the web sign-in tests (web-auth-*.test.ts, account-contact,
 * public). Each of those files runs on a schema of its own: the integrations
 * rows (whether SMS and email are "configured") and the code limits are
 * global, so files must not see each other's.
 *
 * The SMS and email fakes from testApp only receive messages while the
 * provider is configured (services/web-auth/delivery.ts providerReady):
 * enableCodeProviders saves Termii and ZeptoMail settings so they are.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import type { Response } from 'supertest'
import type { AppContext } from '../src/context'
import { adminUsers, users, type UserRow } from '../src/db/schema'
import { newReferralCode } from '../src/lib/crypto'
import { invalidateIntegrations, saveIntegration } from '../src/services/integrations'
import { putSetting } from '../src/services/settings'
import { deliveriesSettled } from '../src/services/web-auth/delivery'
import { clearPublicCache } from '../src/services/web-auth/public'
import { isolatedSchema, telegramId, testApp, uniqueUsername } from './helpers'

export { deliveriesSettled }

const meta = { ipHash: 'iphash-web-auth-tests', userAgent: 'vitest', requestId: randomUUID(), route: 'test setup' }

/** testApp on a fresh schema, with the per-IP code cap raised (every request here comes from 127.0.0.1) */
export async function webAuthApp(label: string, overrides: Parameters<typeof testApp>[0] = {}) {
  const schema = await isolatedSchema(label)
  const app = testApp(overrides, { schema })
  await putSetting(app.db, 'auth.ip_hourly_cap', 10_000, null)
  return { ...app, schema }
}

async function setupAdmin(ctx: AppContext): Promise<string> {
  const [a] = await ctx.db
    .insert(adminUsers)
    .values({ name: 'Provider setup', username: `prov_${randomBytes(4).toString('hex')}`, role: 'super_admin' })
    .returning({ id: adminUsers.id })
  return a!.id
}

/** Termii and ZeptoMail switched on with keys, so codes go to the fakes (and no devCode comes back) */
export async function enableCodeProviders(ctx: AppContext, which: { sms?: boolean; email?: boolean } = { sms: true, email: true }): Promise<void> {
  const by = await setupAdmin(ctx)
  if (which.sms) await saveIntegration(ctx, by, 'termii', { secrets: { apiKey: `TLtest${randomBytes(8).toString('hex')}` }, enabled: true }, meta)
  if (which.email) {
    await saveIntegration(ctx, by, 'zeptomail', { secrets: { token: `zepto${randomBytes(12).toString('hex')}` }, config: { fromAddress: 'codes@example.com' }, enabled: true }, meta)
  }
  invalidateIntegrations(ctx)
  clearPublicCache(ctx)
}

/** Switches providers off again (the devCode path outside production, NOT_READY in production) */
export async function disableCodeProviders(ctx: AppContext, which: { sms?: boolean; email?: boolean }): Promise<void> {
  const by = await setupAdmin(ctx)
  if (which.sms) await saveIntegration(ctx, by, 'termii', { enabled: false }, meta)
  if (which.email) await saveIntegration(ctx, by, 'zeptomail', { enabled: false }, meta)
  invalidateIntegrations(ctx)
  clearPublicCache(ctx)
}

let emailSeq = 0
export function uniqueEmail(prefix = 'p'): string {
  emailSeq += 1
  return `${prefix}${emailSeq}.${randomBytes(4).toString('hex')}@example.com`
}

/** A strong password nobody else uses */
export function newPassword(): string {
  return `Pw-${randomBytes(8).toString('hex')}`
}

/** The refresh token a response set in rw_rt, or null */
export function refreshCookieOf(res: Response): string | null {
  const raw = res.headers['set-cookie'] as unknown as string[] | string | undefined
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  for (const c of list) {
    const m = /^rw_rt=([^;]*)/.exec(c)
    if (m) return m[1] ? decodeURIComponent(m[1]) : ''
  }
  return null
}

/** The whole rw_rt Set-Cookie line, or null */
export function setCookieLine(res: Response): string | null {
  const raw = res.headers['set-cookie'] as unknown as string[] | string | undefined
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  return list.find((c) => c.startsWith('rw_rt=')) ?? null
}

/** Waits for the messages sent after the response, then reads the code a fake received */
export async function codeSentTo(fake: { codeFor(to: string): string | null }, to: string): Promise<string> {
  await deliveriesSettled()
  const code = fake.codeFor(to)
  expect(code, `no code was sent to ${to}`).toMatch(/^\d{6}$/)
  return code as string
}

/** A code that is not `code` */
export function wrongCode(code: string): string {
  return code === '000000' ? '111111' : '000000'
}

/**
 * A Telegram-era account (spec 1.5): a Telegram id, no password, optionally
 * a phone verified through Telegram and a balance.
 */
export async function legacyAccount(ctx: AppContext, opts: { phone?: string | null; balance?: number; fullName?: string } = {}): Promise<UserRow> {
  const now = new Date(ctx.now())
  const [row] = await ctx.db
    .insert(users)
    .values({
      telegramId: telegramId(),
      tgFirstName: 'Ada',
      username: uniqueUsername('tg'),
      fullName: opts.fullName ?? 'Ada Telegram',
      phone: opts.phone ?? null,
      phoneVerifiedAt: opts.phone ? now : null,
      referralCode: newReferralCode(),
      signedUpAt: now,
      lastSeenAt: now,
      balanceCache: opts.balance ?? 0,
      signupChannel: 'telegram',
    })
    .returning()
  if (!row) throw new Error('legacy account insert failed')
  return row
}

/** Requests with the cookie headers the web app sends to /refresh and /logout */
export function withCookie<T extends { set(name: string, value: string): T }>(req: T, token: string | null, extra: Record<string, string> = {}): T {
  let r = req.set('X-Raffwin', '1')
  if (token !== null) r = r.set('Cookie', `rw_rt=${encodeURIComponent(token)}`)
  for (const [k, v] of Object.entries(extra)) r = r.set(k, v)
  return r
}
