/**
 * Locks and the connection pool (18 Dec 2026). A request that waits on a lock
 * holds a pooled connection while it waits. Two ways that froze the API:
 *
 *   the holder needs a second connection (the admin password checks, the
 *   test-send cap, a refused reset link): with as many waiters as the pool
 *   has connections it never gets one, and nothing on the server answers;
 *
 *   anyone can send the request (sign-in, codes, resends, the audit row of
 *   every admin request): a flood on one key parks every connection on that
 *   one lock for as long as its holder takes.
 *
 * Each test sends more parallel requests than the pool has connections at
 * one key, often while a connection of the test's own holds the lock (a slow
 * holder), and checks that every request answers within LIMIT_MS (an answer
 * or 429), that GET /health answers during the flood, and that the cap the
 * lock exists for still holds. Runs in a schema of its own.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import pg from 'pg'
import type { Test } from 'supertest'
import { describe, expect, inject, it } from 'vitest'
import { LOGIN_FAILED_MESSAGE, LOGIN_LOCK } from '@raffwin/shared'
import { verifyChain } from '../src/admin/audit'
import { TEST_SENDS_PER_HOUR } from '../src/admin/messages'
import { WRONG_ANSWER_KINDS, WRONG_SECRETS_PER_ADMIN_PER_HOUR } from '../src/admin/secret-guard'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminPasswordResets, adminUsers, auditLog, authChallenges, securityEvents } from '../src/db/schema'
import { hashClientIp, sha256Hex } from '../src/lib/crypto'
import { LOCK_KEYS } from '../src/lib/locks'
import { CODE_LIMITS } from '../src/services/web-auth/limits'
import { identifierKey } from '../src/services/web-auth/login-lock'
import { raffleBody } from '@raffwin/shared/admin-schemas'
import { updateRaffle } from '../src/admin/operations'
import { invalidateIntegrations } from '../src/services/integrations'
import { createRaffle, credit, webMember } from './fixtures'
import { initData, nigerianPhone, telegramId, TEST_POOL_SIZE } from './helpers'
import { enableCodeProviders, webAuthApp } from './web-auth-helpers'

const MASTER = 'pool-locks-master-password-2026'
const app = await webAuthApp('pool_locks', { ADMIN_MASTER_PASSWORD_HASH: await hashPassword(MASTER), PUBLIC_APP_URL: 'https://raffwintest.example/' })
const { http, db, ctx, sms, clock, schema } = app
await enableCodeProviders(ctx)

/** Three times the pool: enough waiters to park every connection with plenty left queueing */
const FLOOD = TEST_POOL_SIZE * 3
/** Every request must answer within this; below the pool's 5 s connection timeout, so a parked pool shows */
const LIMIT_MS = 4_000

interface Answer {
  /** 0: no answer within LIMIT_MS */
  status: number
  body: { error?: { code?: string; message?: string }; [k: string]: unknown }
}

async function answer(req: Test): Promise<Answer> {
  try {
    const res = await req.timeout(LIMIT_MS)
    return { status: res.status, body: res.body as Answer['body'] }
  } catch (error) {
    // A timeout is the failure these tests look for: kept as status 0 so the assertion names it
    return { status: 0, body: { error: { message: `no answer within ${LIMIT_MS} ms: ${error instanceof Error ? error.message : String(error)}` } } }
  }
}

/** FLOOD requests at once, and GET /health asked while they are in flight */
async function flood(make: (i: number) => Test): Promise<{ answers: Answer[]; health: Answer }> {
  const pending = Array.from({ length: FLOOD }, (_, i) => answer(make(i)))
  await new Promise((resolve) => setTimeout(resolve, 100))
  const health = await answer(http.get('/health'))
  return { answers: await Promise.all(pending), health }
}

/** Every request answered with one of `allowed`, and the server stayed up for everyone else */
function expectPrompt(f: { answers: Answer[]; health: Answer }, allowed: number[]): void {
  expect(f.health.status, `GET /health during the flood: ${JSON.stringify(f.health.body)}`).toBe(200)
  for (const a of f.answers) expect(allowed, `${a.status}: ${JSON.stringify(a.body)}`).toContain(a.status)
}

/**
 * Takes a lock on a connection of the test's own (not the app's pool) and
 * keeps it until release(): a holder that is slow, as argon2 under load or a
 * long draw would be.
 */
async function holdLock(text: string, values: unknown[]): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: inject('testDatabaseUrl'), options: `-c search_path=${schema}` })
  await client.connect()
  await client.query('begin')
  await client.query(text, values)
  return async () => {
    try {
      await client.query('commit')
    } finally {
      await client.end()
    }
  }
}

async function whileHeld(text: string, values: unknown[], make: (i: number) => Test) {
  const release = await holdLock(text, values)
  try {
    return await flood(make)
  } finally {
    await release()
  }
}

let ipSeq = Math.floor(Math.random() * 200) * 1000
function clientIp(): string {
  ipSeq += 1
  return `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`
}

async function adminAccount(extra: Partial<typeof adminUsers.$inferInsert> = {}) {
  const tg = telegramId()
  const password = `pw-${randomUUID()}`
  const [row] = await db
    .insert(adminUsers)
    .values({ name: 'Pool Admin', username: `pool_${tg}`, telegramUsername: `pool${tg}`, telegramId: tg, role: 'super_admin', passwordHash: await hashPassword(password), ...extra })
    .returning()
  return { row: row!, tg, password }
}

/** Signed in the Telegram way; returns the bearer header */
async function session(a: Awaited<ReturnType<typeof adminAccount>>): Promise<{ authorization: string }> {
  const ticket = await issueTicket(ctx, a.row.id, a.tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: a.tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { authorization: `Bearer ${res.body.token as string}` }
}

const login = (identifier: string, password: string, ip = clientIp()) => http.post('/v1/auth/login').set('X-Forwarded-For', ip).send({ identifier, password })
const resetStart = (identifier: string) => http.post('/v1/auth/reset/start').set('X-Forwarded-For', clientIp()).send({ identifier })

describe('a lock whose holder uses other pooled connections never has waiters', () => {
  it('admin password checks (/me/password): parallel guesses answer at once, the server stays up, and the limit of wrong answers holds', { timeout: 60_000 }, async () => {
    const a = await adminAccount()
    const auth = await session(a)
    const guess = () => http.post('/admin/v1/me/password').set(auth).send({ current: `guess-${randomUUID()}`, next: 'a-new-long-password-1' })

    const first = await flood(guess)
    expectPrompt(first, [400, 429, 401])
    // Checks for one admin run one at a time: the others are told so instead of queueing
    expect(first.answers.some((r) => r.status === 429 && /Another check on this account is still running/.test(r.body.error?.message ?? ''))).toBe(true)

    // Keep guessing in parallel until the fifth wrong answer has ended the session
    for (let wave = 0; wave < 15; wave += 1) {
      const f = await flood(guess)
      expectPrompt(f, [400, 429, 401])
      if (f.answers.every((r) => r.status === 401)) break
    }
    expect((await http.get('/admin/v1/me').set(auth)).status).toBe(401)
    const wrong = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(securityEvents)
      .where(and(inArray(securityEvents.kind, [...WRONG_ANSWER_KINDS]), sql`${securityEvents.details}->>'adminId' = ${a.row.id}`))
    expect(wrong[0]?.n).toBe(WRONG_SECRETS_PER_ADMIN_PER_HOUR)
  })

  it('test sends of a broadcast: parallel tests answer at once, and exactly TEST_SENDS_PER_HOUR paid texts go out', { timeout: 60_000 }, async () => {
    const auth = await session(await adminAccount())
    const phones: string[] = []
    const send = () => {
      const testPhone = nigerianPhone()
      phones.push(testPhone)
      return http.post('/admin/v1/broadcasts').set(auth).send({ text: 'Test', audience: { type: 'all' }, channels: ['sms'], smsText: 'Test', test: true, testPhone })
    }
    let accepted = 0
    let capped = false
    for (let wave = 0; wave < 15 && !capped; wave += 1) {
      const f = await flood(send)
      expectPrompt(f, [201, 429])
      accepted += f.answers.filter((r) => r.status === 201).length
      // A wave with no send at all, where the one that held the lock was refused by the cap (the rest: busy)
      capped = f.answers.every((r) => r.status === 429) && f.answers.some((r) => /the limit is/.test(r.body.error?.message ?? ''))
    }
    expect(capped).toBe(true)
    expect(accepted).toBe(TEST_SENDS_PER_HOUR)
    expect(phones.filter((p) => sms.last(p) !== null)).toHaveLength(TEST_SENDS_PER_HOUR)
  })

  it('an admin email reset link: a flood on one link while it is in use answers 429 at once, and the link still works after', async () => {
    const a = await adminAccount({ email: `pool.${randomBytes(4).toString('hex')}@example.com`, emailVerifiedAt: new Date() })
    const token = randomBytes(32).toString('base64url')
    const [link] = await db
      .insert(adminPasswordResets)
      .values({ adminId: a.row.id, telegramId: null, method: 'email', tokenHash: sha256Hex(token), expiresAt: new Date(ctx.now() + 30 * 60_000) })
      .returning()
    const complete = () => http.post('/admin/v1/auth/reset/complete').set('X-Forwarded-For', clientIp()).send({ token, password: `new-password-${randomUUID()}` })

    const held = await whileHeld('select id from admin_password_resets where id = $1 for update', [link!.id], complete)
    expectPrompt(held, [429])
    expect(held.answers.every((r) => r.body.error?.message === 'This reset link is already being used. Try again in a moment.')).toBe(true)

    const done = await complete()
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    expect((await complete()).status).toBe(401)
  })
})

describe('locks anyone can reach answer 429 at once instead of queueing', () => {
  it('sign-in (one phone): a flood while an attempt is being checked, then the per-identifier lock still counts every failure', { timeout: 60_000 }, async () => {
    const m = await webMember(app)
    const held = await whileHeld('select pg_advisory_xact_lock($1, hashtext($2))', [LOCK_KEYS.loginSpace, identifierKey(m.phone!)], () => login(m.phone!, `guess-${randomUUID()}`))
    expectPrompt(held, [429])
    expect(held.answers.every((r) => /Another sign-in with these details/.test(r.body.error?.message ?? ''))).toBe(true)

    // Parallel wrong guesses from one address until the identifier locks for it
    const from = clientIp()
    let locked = false
    for (let wave = 0; wave < 15 && !locked; wave += 1) {
      const f = await flood(() => login(m.phone!, `guess-${randomUUID()}`, from))
      expectPrompt(f, [401, 429])
      locked = f.answers.some((r) => r.status === 401 && r.body.error?.message !== LOGIN_FAILED_MESSAGE)
    }
    expect(locked).toBe(true)
    const failures = await db.select().from(securityEvents).where(and(eq(securityEvents.kind, 'login_failed'), eq(securityEvents.userId, m.userId)))
    expect(failures).toHaveLength(LOGIN_LOCK.perIpFailures)
    // Locked: the right password from there is not even checked
    expect((await login(m.phone!, m.password, from)).body.error?.message).not.toBe(LOGIN_FAILED_MESSAGE)
  })

  it('codes (one destination): a flood while a code is being made, then the per-destination cap still holds', { timeout: 60_000 }, async () => {
    const phone = nigerianPhone()
    const held = await whileHeld('select pg_advisory_xact_lock($1, hashtext($2))', [LOCK_KEYS.codeDestinationSpace, `code:${phone}`], () => resetStart(phone))
    expectPrompt(held, [429])
    expect(held.answers.every((r) => /Another code for this number or email/.test(r.body.error?.message ?? ''))).toBe(true)

    let capped = false
    for (let wave = 0; wave < 15 && !capped; wave += 1) {
      const f = await flood(() => resetStart(phone))
      expectPrompt(f, [200, 429])
      capped = f.answers.every((r) => r.status === 429) && f.answers.some((r) => /Too many codes/.test(r.body.error?.message ?? ''))
    }
    expect(capped).toBe(true)
    const made = await db.select().from(authChallenges).where(eq(authChallenges.destination, phone))
    expect(made).toHaveLength(CODE_LIMITS.perDestinationHour)
  })

  it('a code resend (one challenge): a flood while it is being resent, then exactly one resend gets through', { timeout: 30_000 }, async () => {
    const phone = nigerianPhone()
    const started = await resetStart(phone)
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const challengeId = started.body.challengeId as string
    const resend = () => http.post('/v1/auth/code/resend').set('X-Forwarded-For', clientIp()).send({ challengeId })

    const held = await whileHeld('select id from auth_challenges where id = $1 for update', [challengeId], resend)
    expectPrompt(held, [429])
    expect(held.answers.every((r) => r.body.error?.message === 'This code is already being sent again. Try again in a moment.')).toBe(true)

    clock.advance(61)
    try {
      const f = await flood(resend)
      expectPrompt(f, [200, 429])
      expect(f.answers.filter((r) => r.status === 200)).toHaveLength(1)
      const [row] = await db.select().from(authChallenges).where(eq(authChallenges.id, challengeId))
      expect(row?.sendCount).toBe(2)
    } finally {
      clock.advance(-61)
    }
  })

  it('admin browser sign-in: a flood on one username, or from one connection, while an attempt is being checked', async () => {
    const a = await adminAccount()
    const handle = a.row.username!
    const usernameKey = sha256Hex(`${ctx.config.IP_HASH_SALT}:admin-username:${handle}`).slice(0, 32)
    const start = (ip: string, username: string) => http.post('/admin/v1/auth/web/start').set('X-Forwarded-For', ip).send({ master: MASTER, username, password: 'not-the-password' })

    const byName = await whileHeld('select pg_advisory_xact_lock($1, hashtext($2))', [LOCK_KEYS.adminWebLoginSpace, `admin-web-user:${usernameKey}`], () => start(clientIp(), handle))
    expectPrompt(byName, [429])
    expect(byName.answers.every((r) => /Another sign-in for this username/.test(r.body.error?.message ?? ''))).toBe(true)

    const ip = clientIp()
    const ipKey = hashClientIp(ip, ctx.config.IP_HASH_SALT)
    const byConnection = await whileHeld('select pg_advisory_xact_lock($1, hashtext($2))', [LOCK_KEYS.adminWebLoginSpace, `admin-web-ip:${ipKey}`], () => start(ip, `ghost_${telegramId()}`))
    expectPrompt(byConnection, [429])
    expect(byConnection.answers.every((r) => /Another sign-in from this connection/.test(r.body.error?.message ?? ''))).toBe(true)
    // Nothing was checked, so nothing counts toward the username's lock
    const counted = await db
      .select()
      .from(securityEvents)
      .where(and(eq(securityEvents.kind, 'admin_web_login_password'), sql`${securityEvents.details}->>'usernameKey' = ${usernameKey}`))
    expect(counted).toHaveLength(0)
  })

  it('the audit row of every admin request: a flood of unsigned admin requests while the audit log is busy leaves the pool free, and every row lands after', async () => {
    // As auditEveryRequest names it (the path inside the admin router)
    const route = 'GET /me'
    const rows = async () =>
      (
        await db
          .select({ n: sql<number>`count(*)::int` })
          .from(auditLog)
          .where(and(eq(auditLog.action, 'admin.request'), eq(auditLog.targetId, route), isNull(auditLog.adminId)))
      )[0]?.n ?? 0
    const before = await rows()
    const held = await whileHeld('select pg_advisory_xact_lock($1)', [LOCK_KEYS.audit], () => http.get('/admin/v1/me'))
    expectPrompt(held, [401])
    await expect.poll(rows, { timeout: 10_000 }).toBe(before + FLOOD)
    expect((await verifyChain(db)).ok).toBe(true)
  })
})

describe('row locks whose holder must finish on its own connection', () => {
  it('a code resend reads the provider settings before it locks the challenge, so code checks on that challenge never wait behind it', { timeout: 60_000 }, async () => {
    const started = await resetStart(nigerianPhone())
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const challengeId = started.body.challengeId as string
    clock.advance(61)
    try {
      // The provider settings are slow to read (cold cache, the table busy): the resend waits on them
      invalidateIntegrations(ctx)
      const release = await holdLock('lock table integrations in access exclusive mode', [])
      let resend: Promise<Answer>
      let during: { answers: Answer[]; health: Answer }
      try {
        resend = answer(http.post('/v1/auth/code/resend').set('X-Forwarded-For', clientIp()).send({ challengeId }))
        await new Promise((resolve) => setTimeout(resolve, 100))
        // Wrong codes on the same challenge, as an attacker or an impatient player would send
        during = await flood(() => http.post('/v1/auth/reset/verify').set('X-Forwarded-For', clientIp()).send({ challengeId, code: '000000', password: 'a-new-long-password-1' }))
      } finally {
        await release()
      }
      // Code checks answered while the resend was still waiting (before: they queued on the
      // challenge row behind it, parked the pool, and /health went silent)
      expectPrompt(during, [400, 429])
      expect([200, 400, 429]).toContain((await resend).status)
    } finally {
      clock.advance(-61)
    }
  })

  it('editing an open raffle reads it through its own transaction, so players entering it at the same moment never freeze the pool', { timeout: 60_000 }, async () => {
    const boss = await adminAccount()
    const raffle = await createRaffle(db, { entryPriceRaffs: 5, entriesTarget: 1_000 })
    const players = await Promise.all(Array.from({ length: FLOOD }, () => webMember(app)))
    await Promise.all(players.map((p) => credit(db, p.userId, 50)))
    const body = raffleBody.parse({
      prizeName: raffle.prizeName,
      model: raffle.model,
      category: raffle.category,
      kind: raffle.kind,
      marketPriceNaira: raffle.marketPriceNaira,
      entryPriceRaffs: raffle.entryPriceRaffs,
      entriesTarget: raffle.entriesTarget,
      deadline: new Date(ctx.now() + 2 * 86_400_000).toISOString(),
      prizes: [
        { position: 1, prizeItem: 'Tecno Spark 20', prizeType: 'physical', costNaira: 10_000 },
        { position: 2, prizeItem: '5,000 Raffs credit', prizeType: 'raffs_credit', raffsValue: 5000 },
        { position: 3, prizeItem: '1,000 Raffs credit', prizeType: 'raffs_credit', raffsValue: 1000 },
      ],
    })
    // The raffle row is busy: the edit waits for it, then every player's entry queues behind the edit
    const release = await holdLock('select id from raffles where id = $1 for update', [raffle.id])
    const edit = updateRaffle(ctx, boss.row.id, raffle.id, body, true).then(
      () => 'saved',
      (error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    const entering = Array.from({ length: FLOOD }, (_, i) => answer(players[i]!.post('/v1/entries', { raffleId: raffle.id, qty: 1, idempotencyKey: randomUUID() })))
    // Long enough for the entries to be parked on the raffle row, each on a pooled connection
    await new Promise((resolve) => setTimeout(resolve, 800))
    await release()
    const health = await answer(http.get('/health'))
    const answers = await Promise.all(entering)
    // Before: the edit got the row, asked the full pool for a second connection, and everything stopped
    expect(await edit).toBe('saved')
    expectPrompt({ answers, health }, [201])
  })
})
