import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { pino } from 'pino'
import supertest from 'supertest'
import { afterAll, inject } from 'vitest'
import { createApp } from '../src/app'
import { loadConfig, type Config } from '../src/config'
import type { AppContext } from '../src/context'
import { createDb } from '../src/db/client'
import { runMigrations } from '../src/db/migrate'
import { AccessTokens } from '../src/lib/access-token'
import { fakeEmail, fakeSms, withChannels } from '../src/lib/channels'
import { signTelegramData } from '../src/lib/telegram-auth'

export const BOT_TOKEN = '1234567890:TEST-token-for-signing-initdata-only'
/** 32 zero bytes, base64url: only ever used to encrypt test TOTP secrets */
export const TEST_ADMIN_DATA_KEY = Buffer.alloc(32).toString('base64url')

/**
 * Real time plus an offset: tests move time instead of sleeping. (A frozen
 * clock would disagree with data the tests build from Date.now().)
 */
export class Clock {
  private offsetMs = 0
  now = () => Date.now() + this.offsetMs
  advance(seconds: number) {
    this.offsetMs += seconds * 1000
  }
}

/**
 * A schema of its own, created and migrated now, for a file whose data must not
 * reach the others (e.g. the one master password row). Never dropped, like the run's.
 */
export async function isolatedSchema(label: string): Promise<string> {
  const schema = `t_${label}_${Date.now()}_${randomBytes(3).toString('hex')}`
  const client = new pg.Client({ connectionString: inject('testDatabaseUrl') })
  await client.connect()
  try {
    await client.query(`create schema "${schema}"`)
  } finally {
    await client.end()
  }
  await runMigrations(inject('testDatabaseUrl'), schema)
  return schema
}

/**
 * The app on the run's schema (or opts.schema), with:
 *   TELEGRAM_LOGIN=full, so the Telegram sign-in tests keep working (legacy,
 *   with an https CORS origin, when NODE_ENV is staging or production, where
 *   config refuses full and http origins);
 *   recording fakes on ctx.channels.sms and ctx.channels.email (also returned
 *   as `sms` and `email`): read sms.codeFor(phone) / email.codeFor(address)
 *   for the one-time code a flow sent, or script a failure with failNext.
 * ctx.sendTelegram and ctx.channels.telegram are one slot (withChannels).
 */
/** Connections in each testApp's pool: the lock tests (pool-locks.test.ts) send more parallel requests than this */
export const TEST_POOL_SIZE = 4

export function testApp(overrides: Partial<Record<keyof Config, string>> = {}, opts: { schema?: string } = {}) {
  const handle = createDb(inject('testDatabaseUrl'), { searchPath: opts.schema ?? inject('testSchema'), max: TEST_POOL_SIZE })
  afterAll(() => handle.close())
  // A staging or production app refuses TELEGRAM_LOGIN=full and http origins (config.ts), so it gets what a server would have
  const serverLike = overrides.NODE_ENV === 'staging' || overrides.NODE_ENV === 'production'
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: inject('testDatabaseUrl'),
    BOT_TOKEN,
    BOT_USERNAME: 'raffwin_test_bot',
    JWT_SECRET: 'x'.repeat(48),
    IP_HASH_SALT: 'test-salt-test-salt',
    ADMIN_DATA_KEY: TEST_ADMIN_DATA_KEY,
    // 'full' is refused by config outside development and test, so a staging or production app gets the real default
    TELEGRAM_LOGIN: serverLike ? 'legacy' : 'full',
    ...(serverLike ? { CORS_ORIGINS: 'https://app.raffwin.test' } : {}),
    // Tests open the same Telegram user twice within a second, which makes the same initData string; the
    // default (single use) is tested where it matters, and legacy mode is single use whatever this says
    INITDATA_SINGLE_USE: 'false',
    ...overrides,
  })
  const clock = new Clock()
  const sms = fakeSms(clock.now)
  const email = fakeEmail(clock.now)
  const ctx: AppContext = withChannels(
    {
      config,
      db: handle.db,
      log: pino({ level: process.env.TEST_LOG ?? 'silent' }),
      tokens: new AccessTokens(config.JWT_SECRET, config.ACCESS_TOKEN_TTL_SECONDS),
      now: clock.now,
    },
    { sms, email },
  )
  const app = createApp(ctx, { rateLimits: { global: 10_000, auth: 10_000 } })
  return { app, ctx, clock, http: supertest(app), db: handle.db, sms, email }
}

let nextTelegramId = 7_000_000_000 + Math.floor(Math.random() * 1_000_000) * 100

/** A fresh Telegram id per call, unique across runs sharing one database. */
export function telegramId(): number {
  nextTelegramId += 1
  return nextTelegramId
}

/** initData exactly as a Telegram client would send it, signed with BOT_TOKEN. */
export function initData(
  user: { id: number; first_name?: string; username?: string },
  opts: { authDate?: number; startParam?: string; token?: string } = {},
): string {
  const fields: Record<string, string> = {
    query_id: `AAH${user.id}`,
    user: JSON.stringify({ first_name: 'Ada', ...user }),
    auth_date: String(opts.authDate ?? Math.floor(Date.now() / 1000)),
    ...(opts.startParam ? { start_param: opts.startParam } : {}),
  }
  fields.hash = signTelegramData(fields, opts.token ?? BOT_TOKEN)
  return new URLSearchParams(fields).toString()
}

/** The `response` string of WebApp.requestContact, signed with BOT_TOKEN. */
export function contactProof(
  userId: number,
  phone: string,
  opts: { authDate?: number; token?: string } = {},
): string {
  const fields: Record<string, string> = {
    contact: JSON.stringify({ user_id: userId, phone_number: phone, first_name: 'Ada' }),
    auth_date: String(opts.authDate ?? Math.floor(Date.now() / 1000)),
  }
  fields.hash = signTelegramData(fields, opts.token ?? BOT_TOKEN)
  return new URLSearchParams(fields).toString()
}

/** A unique valid Nigerian mobile number per call. */
let phoneSeq = Math.floor(Math.random() * 9_000_000)
export function nigerianPhone(): string {
  phoneSeq += 1
  return `+234803${String(phoneSeq).padStart(7, '0')}`
}

export function uniqueUsername(prefix = 'u'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`
}
