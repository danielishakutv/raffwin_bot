/**
 * The Termii and ZeptoMail clients (spec 3.2, 8.3.4) against a local stub HTTP
 * server started here: never the real services. Covers the exact request
 * shapes, success, refusals (wrong key, bad destination), slow-down, timeout,
 * provider errors, redirects not followed, the address rules, and the senders
 * that read their settings from the integrations table and record outcomes.
 * A schema of its own: the integrations rows are global.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { smsInfo, smsUnits } from '@raffwin/shared/messaging'
import { adminUsers, integrations, notifications } from '../src/db/schema'
import { ProviderError } from '../src/lib/channels'
import { termiiBalance, termiiNumber, termiiSend, termiiSender } from '../src/providers/termii'
import { zeptoMailSend, zeptoMailSender } from '../src/providers/zeptomail'
import { invalidateIntegrations, saveIntegration, type TermiiSettings, type ZeptoMailSettings } from '../src/services/integrations'
import { providerFetch } from '../src/services/messaging/provider-http'
import { sendOutboundOnce } from '../src/services/messaging/outbound-loop'
import { enqueue } from '../src/services/notify'
import { webMember } from './fixtures'
import { isolatedSchema, testApp } from './helpers'

const schema = await isolatedSchema('providers')
const app = testApp({}, { schema })
const { ctx, db } = app
const meta = { ipHash: 'iphash-providers', userAgent: 'vitest', requestId: randomUUID(), route: 'test' }

/* The stub ------------------------------------------------------------------------- */

interface Seen {
  method: string
  path: string
  query: URLSearchParams
  headers: IncomingMessage['headers']
  body: unknown
}
type Reply = (req: Seen, res: ServerResponse) => void

let server: Server
let origin = ''
const seen: Seen[] = []
let reply: Reply = (_req, res) => json(res, 200, {})

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: Buffer) => (raw += c.toString()))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://stub')
      const s: Seen = { method: req.method ?? '', path: url.pathname, query: url.searchParams, headers: req.headers, body: raw ? JSON.parse(raw) : null }
      seen.push(s)
      reply(s, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})
beforeEach(() => {
  seen.length = 0
  reply = (_req, res) => json(res, 200, {})
})

const termii: TermiiSettings = { baseUrl: 'https://v3.api.termii.com', senderId: 'RaffleWin', channel: 'dnd', apiKey: 'TLsecret-api-key-1234' }
const zepto: ZeptoMailSettings = { host: 'api.zeptomail.com', fromAddress: 'noreply@raffwin.example', fromName: 'Raffle Win', replyTo: 'help@raffwin.example', token: 'zepto-token-abcdef' }
const viaStub = { endpoint: (path: string) => `${origin}${path}` }

async function failure(p: Promise<unknown>): Promise<ProviderError> {
  const e = await p.then(
    () => null,
    (error: unknown) => error,
  )
  expect(e).toBeInstanceOf(ProviderError)
  const pe = e as ProviderError
  // Safe to log: never the key, the token or the stub's address
  expect(pe.message).not.toContain(termii.apiKey)
  expect(pe.message).not.toContain(zepto.token)
  expect(pe.message).not.toContain('127.0.0.1')
  return pe
}

/* Termii --------------------------------------------------------------------------- */

describe('Termii', () => {
  it('sends the documented request and reads the message id; units are counted like the network', async () => {
    reply = (_req, res) => json(res, 200, { code: 'ok', message_id: '3017544054459493', message: 'Successfully Sent', balance: 9, user: 'Raffle Win' })
    const text = 'Your code is 123456. It works for 10 minutes.'
    const r = await termiiSend(termii, '+2348031234567', text, viaStub)
    expect(r).toEqual({ providerId: '3017544054459493', units: 1 })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/api/sms/send' })
    expect(seen[0]!.headers['content-type']).toBe('application/json')
    expect(seen[0]!.body).toEqual({ api_key: termii.apiKey, to: '2348031234567', from: 'RaffleWin', sms: text, type: 'plain', channel: 'dnd' })

    // 161 GSM characters = 2 pages; one naira sign makes it UCS-2
    const long = 'a'.repeat(161)
    expect((await termiiSend(termii, '+2348031234567', long, viaStub)).units).toBe(2)
    expect(smsInfo('a'.repeat(160)).pages).toBe(1)
    expect(smsInfo('a'.repeat(306)).pages).toBe(2)
    expect(smsInfo('a'.repeat(307)).pages).toBe(3)
    expect(smsInfo('₦'.repeat(70))).toMatchObject({ encoding: 'ucs2', pages: 1 })
    expect(smsInfo('₦'.repeat(71))).toMatchObject({ encoding: 'ucs2', pages: 2 })
    expect(smsInfo('{}'.repeat(80))).toMatchObject({ encoding: 'gsm7', length: 320, pages: 3 })
    expect(smsUnits('a'.repeat(161), 10)).toBe(20)
  })

  it('refuses a number that is not a Nigerian mobile before calling anyone', async () => {
    expect(termiiNumber('+2348031234567')).toBe('2348031234567')
    expect(termiiNumber('08031234567')).toBeNull()
    expect(termiiNumber('+447700900123')).toBeNull()
    expect((await failure(termiiSend(termii, '+447700900123', 'hi', viaStub))).kind).toBe('bad_destination')
    expect(seen).toHaveLength(0)
  })

  it('classifies what Termii answers: wrong key, bad number, other refusal, slow down, its own errors', async () => {
    reply = (_req, res) => json(res, 401, { message: 'Invalid API key' })
    expect(await failure(termiiSend(termii, '+2348031234567', 'hi', viaStub))).toMatchObject({ kind: 'rejected', status: 401, provider: 'termii' })

    reply = (_req, res) => json(res, 400, { message: 'Invalid phone number' })
    expect((await failure(termiiSend(termii, '+2348031234567', 'hi', viaStub))).kind).toBe('bad_destination')

    reply = (_req, res) => json(res, 400, { message: 'Sender ID not approved' })
    expect((await failure(termiiSend(termii, '+2348031234567', 'hi', viaStub))).kind).toBe('rejected')

    reply = (_req, res) => json(res, 429, { message: 'Too many requests' }, { 'retry-after': '7' })
    expect(await failure(termiiSend(termii, '+2348031234567', 'hi', viaStub))).toMatchObject({ kind: 'rate_limited', retryAfterMs: 7000 })

    reply = (_req, res) => json(res, 503, { message: 'down' })
    expect((await failure(termiiSend(termii, '+2348031234567', 'hi', viaStub))).kind).toBe('unreachable')

    // A 200 without a message id is a refusal in Termii's own words
    reply = (_req, res) => json(res, 200, { message: 'Insufficient balance' })
    expect(await failure(termiiSend(termii, '+2348031234567', 'hi', viaStub))).toMatchObject({ kind: 'rejected' })
  })

  it('gives up after the timeout, and never follows a redirect', async () => {
    reply = (_req, res) => setTimeout(() => json(res, 200, { message_id: 'late' }), 600)
    const slow = await failure(termiiSend(termii, '+2348031234567', 'hi', { ...viaStub, timeoutMs: 150 }))
    expect(slow.kind).toBe('unreachable')
    expect(slow.message).toMatch(/No answer within/)

    reply = (_req, res) => {
      res.writeHead(302, { location: `${origin}/elsewhere` })
      res.end()
    }
    expect((await failure(termiiSend(termii, '+2348031234567', 'hi', viaStub))).kind).toBe('rejected')
    expect(seen.some((s) => s.path === '/elsewhere')).toBe(false)
  })

  it('reads the balance for the test button', async () => {
    reply = (_req, res) => json(res, 200, { user: 'Raffle Win', balance: 1520.5, currency: 'NGN' })
    expect(await termiiBalance(termii, viaStub)).toEqual({ balance: 1520.5, currency: 'NGN' })
    expect(seen[0]).toMatchObject({ method: 'GET', path: '/api/get-balance' })
    expect(seen[0]!.query.get('api_key')).toBe(termii.apiKey)
  })

  it('only ever calls a https termii.com address (spec 8.3.4)', async () => {
    const e = await failure(termiiSend({ ...termii, baseUrl: 'https://termii.com.evil.example' }, '+2348031234567', 'hi'))
    expect(e.kind).toBe('not_configured')
    expect((await failure(termiiSend({ ...termii, baseUrl: 'http://v3.api.termii.com' }, '+2348031234567', 'hi'))).kind).toBe('not_configured')
  })
})

/* ZeptoMail ------------------------------------------------------------------------ */

const mail = { to: 'Ada@Example.com', toName: 'Ada Obi', subject: 'Hello', text: 'Plain body', html: '<p>HTML body</p>', purpose: 'test' }

describe('ZeptoMail', () => {
  it('sends the documented request with the Zoho-enczapikey header and reads the request id', async () => {
    reply = (_req, res) => json(res, 201, { data: [{ code: 'EM_104', message: 'Email request received' }], message: 'OK', request_id: 'req-123' })
    expect(await zeptoMailSend(zepto, mail, { origin })).toEqual({ providerId: 'req-123' })
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/v1.1/email' })
    expect(seen[0]!.headers.authorization).toBe(`Zoho-enczapikey ${zepto.token}`)
    expect(seen[0]!.body).toEqual({
      from: { address: zepto.fromAddress, name: 'Raffle Win' },
      to: [{ email_address: { address: 'ada@example.com', name: 'Ada Obi' } }],
      subject: 'Hello',
      htmlbody: '<p>HTML body</p>',
      textbody: 'Plain body',
      reply_to: [{ address: 'help@raffwin.example', name: 'Raffle Win' }],
    })
  })

  it('classifies refusals: wrong token, bad address, slow down, provider errors, timeout', async () => {
    reply = (_req, res) => json(res, 401, { error: { code: 'TM_3201', message: 'Invalid API Token found' } })
    expect((await failure(zeptoMailSend(zepto, mail, { origin }))).kind).toBe('rejected')

    reply = (_req, res) => json(res, 400, { error: { code: 'TM_4001', message: 'Bad request', details: [{ code: 'SM_128', target: 'to', message: 'Invalid email address' }] } })
    expect((await failure(zeptoMailSend(zepto, mail, { origin }))).kind).toBe('bad_destination')

    reply = (_req, res) => json(res, 422, { error: { message: 'Domain not verified', details: [{ target: 'from', message: 'Sender address is not verified' }] } })
    expect((await failure(zeptoMailSend(zepto, mail, { origin }))).kind).toBe('rejected')

    reply = (_req, res) => json(res, 429, {})
    expect((await failure(zeptoMailSend(zepto, mail, { origin }))).kind).toBe('rate_limited')

    reply = (_req, res) => json(res, 429, { error: { code: 'TM_3601', message: 'Too many requests' } })
    expect((await failure(zeptoMailSend(zepto, mail, { origin }))).message).toBe('ZeptoMail asked us to slow down (429): Too many requests')

    // What live got on 20 Dec 2026: no credit left, which no wait will fix
    reply = (_req, res) =>
      json(res, 429, { error: { code: 'TM_5001', details: [{ code: 'LE_102', message: 'Credit exhausted' }], message: 'Resource Limit Exhausted.', request_id: 'r1' } })
    const noCredit = await failure(zeptoMailSend(zepto, mail, { origin }))
    expect(noCredit.kind).toBe('rejected')
    expect(noCredit.message).toMatch(/no email credit left.*Credit exhausted.*Buy email credits/)

    reply = (_req, res) => json(res, 500, {})
    expect((await failure(zeptoMailSend(zepto, mail, { origin }))).kind).toBe('unreachable')

    reply = (_req, res) => setTimeout(() => json(res, 201, { request_id: 'late' }), 600)
    expect((await failure(zeptoMailSend(zepto, mail, { origin, timeoutMs: 150 }))).kind).toBe('unreachable')

    // Not an address at all: refused before any call
    const before = seen.length
    expect((await failure(zeptoMailSend(zepto, { ...mail, to: 'not an email' }, { origin }))).kind).toBe('bad_destination')
    expect(seen.length).toBe(before)
  })

  it('only sends the token to a ZeptoMail data centre (spec 8.3.4)', async () => {
    expect((await failure(zeptoMailSend({ ...zepto, host: 'smtp.evil.example' as ZeptoMailSettings['host'] }, mail))).kind).toBe('not_configured')
  })
})

/* The senders: settings from the integrations table, outcomes recorded ------------------ */

describe('senders on ctx.channels', () => {
  it('refuse as not configured until a key is saved, then send through it and record the outcome', async () => {
    const sms = termiiSender(ctx, viaStub)
    const email = zeptoMailSender(ctx, { origin })
    expect((await failure(sms.send('+2348031234567', 'hi'))).kind).toBe('not_configured')
    expect((await failure(email.send(mail))).kind).toBe('not_configured')
    expect(seen).toHaveLength(0)

    const [admin] = await db
      .insert(adminUsers)
      .values({ name: 'Providers admin', username: `prov_${randomBytes(4).toString('hex')}`, role: 'super_admin' })
      .returning({ id: adminUsers.id })
    await saveIntegration(ctx, admin!.id, 'termii', { secrets: { apiKey: termii.apiKey }, enabled: true }, meta)
    await saveIntegration(ctx, admin!.id, 'zeptomail', { secrets: { token: zepto.token }, config: { fromAddress: zepto.fromAddress }, enabled: true }, meta)
    invalidateIntegrations(ctx)

    reply = (req, res) => (req.path === '/api/sms/send' ? json(res, 200, { message_id: 'm-1' }) : json(res, 201, { request_id: 'r-1' }))
    expect(await sms.send('+2348031234567', 'hello')).toEqual({ providerId: 'm-1', units: 1 })
    expect(await email.send(mail)).toEqual({ providerId: 'r-1' })
    expect((seen[0]!.body as { api_key: string }).api_key).toBe(termii.apiKey)

    // Five failures in a row raise provider_failing; a wrong number does not count
    reply = (_req, res) => json(res, 500, {})
    for (let i = 0; i < 4; i++) await failure(sms.send('+2348031234567', 'hello'))
    await failure(sms.send('+447700900123', 'hello'))
    let [row] = await db.select().from(integrations).where(eq(integrations.key, 'termii'))
    expect(row!.consecutiveFailures).toBe(4)
    await failure(sms.send('+2348031234567', 'hello'))
    ;[row] = await db.select().from(integrations).where(eq(integrations.key, 'termii'))
    expect(row!.consecutiveFailures).toBe(5)
    expect(row!.lastFailureMessage).not.toContain(termii.apiKey)
  })
})

describe('an answer that never came', () => {
  it('tells "never reached the provider" from "sent, answer lost"', async () => {
    reply = (_req, res) => setTimeout(() => json(res, 200, { message_id: 'late' }), 600)
    const slow = await failure(providerFetch('termii', `${origin}/api/sms/send`, { method: 'POST', body: {} }, 150))
    expect(slow).toMatchObject({ kind: 'unreachable', outcomeUnknown: true })

    // A port nobody listens on: the request never left, so a resend is safe
    const closed = createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>((resolve) => closed.close(() => resolve()))
    const refused = await failure(providerFetch('termii', `http://127.0.0.1:${port}/api/sms/send`, { method: 'POST', body: {} }))
    expect(refused).toMatchObject({ kind: 'unreachable', outcomeUnknown: false })
    expect(refused.message).toBe('Could not connect (ECONNREFUSED).')

    // A 5xx is an answer: the provider says it did not take the message
    reply = (_req, res) => json(res, 503, {})
    expect(await failure(termiiSend(termii, '+2348031234567', 'hi', viaStub))).toMatchObject({ kind: 'unreachable', outcomeUnknown: false })
  })

  it('a text Termii took but answered too late is sent once more at most, then failed as possibly delivered', async () => {
    const [admin] = await db
      .insert(adminUsers)
      .values({ name: 'Outbox admin', username: `obx_${randomBytes(4).toString('hex')}`, role: 'super_admin' })
      .returning({ id: adminUsers.id })
    await saveIntegration(ctx, admin!.id, 'termii', { secrets: { apiKey: termii.apiKey }, enabled: true }, meta)
    invalidateIntegrations(ctx)
    const fake = ctx.channels.sms
    ctx.channels.sms = termiiSender(ctx, { ...viaStub, timeoutMs: 150 })
    // Termii queues the text, then answers after our timeout
    reply = (_req, res) => setTimeout(() => json(res, 200, { message_id: 'late' }), 400)
    const settle = () => new Promise((resolve) => setTimeout(resolve, 450))
    try {
      const m = await webMember(app)
      expect(await enqueue(db, { userId: m.userId, kind: 'raffle_won', text: '<b>You won</b>\n\nA phone', dedupeKey: `won-${randomUUID()}` })).toBe('queued')
      const first = await sendOutboundOnce(ctx, { gapMs: 0 })
      expect(first.retried).toBe(1)
      await settle()
      app.clock.advance(65)
      const second = await sendOutboundOnce(ctx, { gapMs: 0 })
      expect(second.failed).toBe(1)
      await settle()
      app.clock.advance(60 * 60)
      await sendOutboundOnce(ctx, { gapMs: 0 })
      await settle()

      expect(seen.filter((s) => s.path === '/api/sms/send')).toHaveLength(2)
      const [row] = await db.select().from(notifications).where(eq(notifications.userId, m.userId)).then((rows) => rows.filter((r) => r.channel === 'sms'))
      expect(row).toMatchObject({ status: 'failed', attempts: 2 })
      expect(row!.error).toContain('may have delivered it')
    } finally {
      ctx.channels.sms = fake
    }
  })
})
