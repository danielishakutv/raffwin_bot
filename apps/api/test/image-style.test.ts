/**
 * The raffle photo's look (11 Dec): crop, position, spacing, backdrop, frame
 * and size are saved with the raffle, refused when out of range, copied by
 * "Run again" and sent to players. And GET /admin/v1/rate, which every admin
 * form uses to show naira beside Raffs.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CUTOUT_IMAGE_STYLE, type ImageStyle, type Raffle } from '@raffwin/shared'
import type { AdminRaffle, AdminRate } from '@raffwin/shared/admin-types'
import { hashPassword, issueTicket } from '../src/admin/session'
import { adminUsers } from '../src/db/schema'
import { createRaffle, member } from './fixtures'
import { initData, telegramId, testApp } from './helpers'

const { http, db, ctx } = testApp()

async function admin(role: 'super_admin' | 'viewer' = 'super_admin') {
  const tg = telegramId()
  const [a] = await db
    .insert(adminUsers)
    .values({ name: 'Photo Admin', username: `photo_${tg}`, telegramUsername: `photo${tg}`, telegramId: tg, role, passwordHash: await hashPassword('x'.repeat(16)) })
    .returning({ id: adminUsers.id })
  const ticket = await issueTicket(ctx, a!.id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { authorization: `Bearer ${res.body.token as string}` }
}

const STYLE: ImageStyle = { fit: 'fill', zoom: 1.6, x: 30, y: 70, padding: 5, backdrop: 'white', frame: true, size: 'large' }

function body(overrides: Record<string, unknown> = {}) {
  return {
    prizeName: 'Square phone photo',
    category: 'Phones',
    kind: 'phone',
    imageUrl: `/v1/media/${randomUUID()}`,
    marketPriceNaira: 200_000,
    entryPriceRaffs: 50,
    entriesTarget: 5000,
    deadline: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    prizes: [{ position: 1, prizeItem: 'Phone', prizeType: 'physical', costNaira: 100_000 }],
    ...overrides,
  }
}

describe('raffle photo look', () => {
  it('saves, changes and copies the look', async () => {
    const a = await admin()
    const made = await http.post('/admin/v1/raffles').set(a).send(body({ imageStyle: STYLE }))
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const raffle = made.body as AdminRaffle
    expect(raffle.imageStyle).toEqual(STYLE)

    const changed = await http.put(`/admin/v1/raffles/${raffle.id}`).set(a).send(body({ imageUrl: raffle.imageUrl, imageStyle: CUTOUT_IMAGE_STYLE }))
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    expect((changed.body as AdminRaffle).imageStyle).toEqual(CUTOUT_IMAGE_STYLE)

    const copy = await http.post(`/admin/v1/raffles/${raffle.id}/copy`).set(a).send({})
    expect(copy.status, JSON.stringify(copy.body)).toBe(201)
    expect((copy.body as AdminRaffle).imageStyle).toEqual(CUTOUT_IMAGE_STYLE)
  })

  it('leaves it empty when not given (the whole photo, framed)', async () => {
    const a = await admin()
    const made = await http.post('/admin/v1/raffles').set(a).send(body())
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    expect((made.body as AdminRaffle).imageStyle).toBeNull()
  })

  it('refuses values out of range', async () => {
    const a = await admin()
    for (const bad of [{ ...STYLE, zoom: 5 }, { ...STYLE, x: 140 }, { ...STYLE, padding: 60 }, { ...STYLE, backdrop: 'pink' }, { ...STYLE, size: 'huge' }]) {
      const res = await http.post('/admin/v1/raffles').set(a).send(body({ imageStyle: bad }))
      expect(res.status, JSON.stringify(bad)).toBe(400)
    }
  })

  it('reaches players with the raffle', async () => {
    const r = await createRaffle(db, { imageUrl: `/v1/media/${randomUUID()}`, imageStyle: STYLE })
    const m = await member(http)
    const list = (await m.get('/v1/raffles')).body as Raffle[]
    expect(list.find((x) => x.id === r.id)?.imageStyle).toEqual(STYLE)
  })
})

describe('GET /admin/v1/rate', () => {
  it('gives any signed-in admin this hour\'s rate and the base', async () => {
    const a = await admin('viewer')
    const res = await http.get('/admin/v1/rate').set(a)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const rate = res.body as AdminRate
    expect(rate.nairaPerRaff).toBeGreaterThan(0)
    expect(rate.baseNairaPerRaff).toBeGreaterThan(0)
    // Within the largest move the settings allow (30%)
    expect(Math.abs(rate.nairaPerRaff / rate.baseNairaPerRaff - 1)).toBeLessThanOrEqual(0.3)
    expect(new Date(rate.expiresAt).getTime()).toBeGreaterThan(Date.now())
  })

  it('is closed without a session', async () => {
    expect((await http.get('/admin/v1/rate')).status).toBe(401)
  })
})
