/**
 * /v1/public (spec 1.4, 5.1, 8.3.2): read without signing in, with nothing
 * personal in it, cached briefly; and the one-click email unsubscribe.
 */
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { users } from '../src/db/schema'
import { invalidateIntegrations } from '../src/services/integrations'
import { clearPublicCache, unsubscribeLink, unsubscribeToken } from '../src/services/web-auth/public'
import { createRaffle, credit, webMember } from './fixtures'
import { testApp } from './helpers'
import { enableCodeProviders, webAuthApp } from './web-auth-helpers'

const PUBLIC_APP_URL = 'https://play.example.com'
const app = await webAuthApp('public', { PUBLIC_APP_URL })
const { http, db, ctx } = app
// Production on the same schema, before any provider is set up
const prod = testApp({ NODE_ENV: 'production', PUBLIC_APP_URL }, { schema: app.schema })
const noBot = testApp({ BOT_TOKEN: '' }, { schema: app.schema })

describe('GET /v1/public/config', () => {
  it('in production with no provider set up: no sign-up channel, no top-up', async () => {
    const res = await prod.http.get('/v1/public/config')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ signup: { phone: false, email: false }, topup: { enabled: false }, env: 'production', botUsername: 'raffwin_test_bot' })
    expect(res.headers['cache-control']).toBe('public, max-age=30')
  })

  it('outside production a channel works without a provider (codes come back as devCode)', async () => {
    const res = await http.get('/v1/public/config')
    expect(res.body).toMatchObject({ signup: { phone: true, email: true }, env: 'test' })
  })

  it('names the channels once their providers are set up, and no bot once it is gone', async () => {
    await enableCodeProviders(ctx)
    clearPublicCache(prod.ctx)
    invalidateIntegrations(prod.ctx)
    expect((await prod.http.get('/v1/public/config')).body.signup).toEqual({ phone: true, email: true })
    expect((await noBot.http.get('/v1/public/config')).body.botUsername).toBeNull()
  })
})

describe('GET /v1/public/raffles', () => {
  it('lists open raffles without signing in, with no entrant names, and leaves drafts out', async () => {
    const open = await createRaffle(db, { prizeName: 'Public Phone' })
    const draft = await createRaffle(db, { status: 'draft', openedAt: null, prizeName: 'Hidden Draft' })
    // A verified phone: entering needs one while SMS works (spec 8.1.14)
    const m = await webMember(app)
    await credit(db, m.userId, 500)
    expect((await m.post('/v1/entries', { raffleId: open.id, qty: 1, idempotencyKey: randomUUID() })).status).toBe(201)
    clearPublicCache(ctx)

    const res = await http.get('/v1/public/raffles')
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('public, max-age=5')
    const ids = res.body.map((r: { id: string }) => r.id)
    expect(ids).toContain(open.id)
    expect(ids).not.toContain(draft.id)
    const card = res.body.find((r: { id: string }) => r.id === open.id)
    expect(card).not.toHaveProperty('entrants')
    expect(JSON.stringify(res.body)).not.toContain(m.username)
  })

  it('answers from a 5 second cache', async () => {
    clearPublicCache(ctx)
    await http.get('/v1/public/raffles')
    const later = await createRaffle(db, { prizeName: 'Arrived Later' })
    const cached = await http.get('/v1/public/raffles')
    expect(cached.body.map((r: { id: string }) => r.id)).not.toContain(later.id)
    clearPublicCache(ctx)
    const fresh = await http.get('/v1/public/raffles')
    expect(fresh.body.map((r: { id: string }) => r.id)).toContain(later.id)
  })

  it('shows one raffle, and 404 for one that does not exist', async () => {
    const raffle = await createRaffle(db)
    const one = await http.get(`/v1/public/raffles/${raffle.id}`)
    expect(one.status).toBe(200)
    expect(one.body).toMatchObject({ id: raffle.id })
    expect(one.body).not.toHaveProperty('entrants')
    expect((await http.get(`/v1/public/raffles/${randomUUID()}`)).status).toBe(404)
    expect((await http.get('/v1/public/raffles/not-an-id')).status).toBe(404)
  })
})

describe('/v1/public/unsubscribe', () => {
  it('builds the link on the public address', async () => {
    const link = unsubscribeLink(ctx, randomUUID())!
    expect(link).toMatch(/^https:\/\/play\.example\.com\/api\/v1\/public\/unsubscribe\?u=/)
  })

  it('GET with a valid token turns email news off and shows a page', async () => {
    const m = await webMember(app, { email: true })
    const res = await http.get(`/v1/public/unsubscribe?u=${encodeURIComponent(unsubscribeToken(ctx, m.userId))}`)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/text\/html/)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.text).toContain('You are unsubscribed')
    const [row] = await db.select().from(users).where(eq(users.id, m.userId))
    expect(row!.contactEmail).toBe(false)
  })

  it('POST (one-click from a mail app) works the same way', async () => {
    const m = await webMember(app, { email: true })
    const res = await http.post(`/v1/public/unsubscribe?u=${encodeURIComponent(unsubscribeToken(ctx, m.userId))}`)
    expect(res.status).toBe(200)
    const [row] = await db.select().from(users).where(eq(users.id, m.userId))
    expect(row!.contactEmail).toBe(false)
  })

  it('refuses a token that is not ours, and changes nothing', async () => {
    const m = await webMember(app, { email: true })
    await db.update(users).set({ contactEmail: true }).where(eq(users.id, m.userId))
    const other = testApp({ JWT_SECRET: 'y'.repeat(48) }, { schema: app.schema })
    for (const u of ['', 'nonsense', unsubscribeToken(other.ctx, m.userId)]) {
      const res = await http.get(`/v1/public/unsubscribe?u=${encodeURIComponent(u)}`)
      expect(res.status).toBe(400)
      expect(res.text).toContain('This link does not work')
    }
    const [row] = await db.select().from(users).where(eq(users.id, m.userId))
    expect(row!.contactEmail).toBe(true)
  })
})
