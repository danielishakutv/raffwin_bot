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

describe('photo sets', () => {
  const photo = () => `/v1/media/${randomUUID()}`

  it('keeps every photo in order, the first as the cover, and sends them to players', async () => {
    const a = await admin()
    const images = [{ url: photo(), style: STYLE }, { url: photo(), style: null }, { url: photo(), style: CUTOUT_IMAGE_STYLE }]
    const made = await http.post('/admin/v1/raffles').set(a).send(body({ imageUrl: null, images }))
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const raffle = made.body as AdminRaffle
    expect(raffle.images).toEqual(images)
    expect(raffle.imageUrl).toBe(images[0]!.url)
    expect(raffle.imageStyle).toEqual(STYLE)

    // Reordered: the new first photo becomes the cover
    const reordered = [images[2]!, images[0]!, images[1]!]
    const put = await http.put(`/admin/v1/raffles/${raffle.id}`).set(a).send(body({ imageUrl: null, images: reordered }))
    expect(put.status, JSON.stringify(put.body)).toBe(200)
    expect((put.body as AdminRaffle).imageUrl).toBe(images[2]!.url)
    expect((put.body as AdminRaffle).images).toEqual(reordered)

    const open = await createRaffle(db, { imageUrl: images[0]!.url, imageStyle: STYLE, images })
    const m = await member(http)
    const seen = ((await m.get('/v1/raffles')).body as Raffle[]).find((x) => x.id === open.id)
    expect(seen?.images).toEqual(images)
  })

  it('treats a single photo from an older app as a set of one', async () => {
    const a = await admin()
    const url = photo()
    const made = await http.post('/admin/v1/raffles').set(a).send(body({ imageUrl: url, imageStyle: STYLE }))
    expect((made.body as AdminRaffle).images).toEqual([{ url, style: STYLE }])
  })

  it('refuses more than 6 photos, or a photo that was not uploaded here', async () => {
    const a = await admin()
    const seven = Array.from({ length: 7 }, () => ({ url: photo(), style: null }))
    expect((await http.post('/admin/v1/raffles').set(a).send(body({ images: seven }))).status).toBe(400)
    expect((await http.post('/admin/v1/raffles').set(a).send(body({ images: [{ url: 'https://example.com/a.jpg', style: null }] }))).status).toBe(400)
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
