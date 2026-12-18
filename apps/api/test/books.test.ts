/**
 * The Books: money outside the platform (spec 4.3, 8.4.7). Runs in a schema of
 * its own, so the summary totals are this file's alone.
 */
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import type { BookAccount, BookEntry, BooksSummary } from '@raffwin/shared/admin-web'
import { hashPassword, issueTicket } from '../src/admin/session'
import { lagosDay } from '../src/admin/books'
import { adminUsers, bookEntries } from '../src/db/schema'
import { createRaffle } from './fixtures'
import { initData, isolatedSchema, telegramId, testApp } from './helpers'

const schema = await isolatedSchema('books')
const { http, db, ctx } = testApp({}, { schema })

interface Admin {
  id: string
  token: string
}

async function makeAdmin(role: string): Promise<Admin> {
  const tg = telegramId()
  const [row] = await db
    .insert(adminUsers)
    .values({ telegramId: tg, telegramUsername: `bk${tg}`, username: `bk_${tg}`, name: `Books ${role}`, role, passwordHash: await hashPassword('pw'), lastLoginAt: new Date() })
    .returning({ id: adminUsers.id })
  const ticket = await issueTicket(ctx, row!.id, tg)
  const res = await http.post('/admin/v1/auth/ticket').send({ ticket, initData: initData({ id: tg }) })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return { id: row!.id, token: res.body.token as string }
}

const fin = await makeAdmin('finance')
const auth = (a: Admin) => ({ authorization: `Bearer ${a.token}` })
const get = (path: string, a: Admin = fin) => http.get(path).set(auth(a))
const post = (path: string, body: object = {}, a: Admin = fin) => http.post(path).set(auth(a)).send(body)
const put = (path: string, body: object, a: Admin = fin) => http.put(path).set(auth(a)).send(body)

const today = lagosDay(Date.now())
const unique = (label: string) => `${label} ${randomUUID().slice(0, 6)}`

async function account(opening = 0, kind = 'bank'): Promise<BookAccount> {
  const res = await post('/admin/v1/books/accounts', { name: unique('Account'), kind, openingBalanceKobo: opening, note: '' })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return res.body as BookAccount
}

async function entry(accountId: string, over: Record<string, unknown> = {}): Promise<BookEntry> {
  const res = await post('/admin/v1/books/entries', {
    accountId,
    direction: 'in',
    amountKobo: 100_000,
    category: 'owner_funding',
    occurredOn: today,
    note: 'Owner put money in',
    idempotencyKey: randomUUID(),
    ...over,
  })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  return res.body as BookEntry
}

const balanceOf = async (id: string) => ((await get('/admin/v1/books/accounts')).body as BookAccount[]).find((a) => a.id === id)

describe('accounts and entries', () => {
  it('reads need books.read and writes books.write', async () => {
    const viewer = await makeAdmin('viewer')
    expect((await get('/admin/v1/books/accounts', viewer)).status).toBe(403)
    expect((await post('/admin/v1/books/accounts', { name: 'Nope', kind: 'cash' }, viewer)).status).toBe(403)
    const boss = await makeAdmin('super_admin')
    const role = await post('/admin/v1/roles', { name: unique('Books reader'), permissions: ['books.read'] }, boss)
    const reader = await makeAdmin(role.body.key as string)
    expect((await get('/admin/v1/books/accounts', reader)).status).toBe(200)
    expect((await get('/admin/v1/books/summary', reader)).status).toBe(200)
    expect((await post('/admin/v1/books/accounts', { name: unique('Nope'), kind: 'cash' }, reader)).status).toBe(403)
  })

  it('keeps amounts above ₦21M exact (bigint, never cast to int)', async () => {
    const a = await account(-5_000_000)
    // ₦25M twice: 5,000,000,000 kobo, past the 32-bit limit
    await entry(a.id, { amountKobo: 2_500_000_000, category: 'sales_settlement' })
    await entry(a.id, { amountKobo: 2_500_000_000, category: 'sales_settlement' })
    await entry(a.id, { direction: 'out', amountKobo: 1_234_567_891, category: 'prize_purchase', note: 'Phones for the draw' })
    const acc = await balanceOf(a.id)
    expect(acc).toMatchObject({ inKobo: 5_000_000_000, outKobo: 1_234_567_891, entries: 3, balanceKobo: -5_000_000 + 5_000_000_000 - 1_234_567_891 })
    // The largest single amount is taken, one more is not
    await entry(a.id, { amountKobo: 100_000_000_000_000, category: 'owner_funding' })
    expect((await post('/admin/v1/books/entries', { accountId: a.id, direction: 'in', amountKobo: 100_000_000_000_001, category: 'other', occurredOn: today, note: 'Too much', idempotencyKey: randomUUID() })).status).toBe(400)
    expect((await balanceOf(a.id))?.inKobo).toBe(100_005_000_000_000)
  })

  it('refuses a day in the future or a day that does not exist', async () => {
    const a = await account()
    const tomorrow = lagosDay(Date.now() + 86_400_000)
    const res = await post('/admin/v1/books/entries', { accountId: a.id, direction: 'in', amountKobo: 500, category: 'other', occurredOn: tomorrow, note: 'From the future', idempotencyKey: randomUUID() })
    expect(res.status).toBe(400)
    expect(res.body.error.fields).toMatchObject({ occurredOn: 'In the future' })
    expect((await post('/admin/v1/books/entries', { accountId: a.id, direction: 'in', amountKobo: 500, category: 'other', occurredOn: '2026-02-30', note: 'No such day', idempotencyKey: randomUUID() })).status).toBe(400)
  })

  it('a second press of Save returns the first entry and writes nothing more', async () => {
    const a = await account()
    const key = randomUUID()
    const body = { accountId: a.id, direction: 'out', amountKobo: 75_000, category: 'delivery', occurredOn: today, note: 'Dispatch rider', idempotencyKey: key }
    const first = await post('/admin/v1/books/entries', body)
    expect(first.status).toBe(201)
    const again = await post('/admin/v1/books/entries', body)
    expect(again.status).toBe(200)
    expect(again.body.id).toBe(first.body.id)
    expect(await db.select().from(bookEntries).where(eq(bookEntries.idempotencyKey, key))).toHaveLength(1)
    // The same key for a different entry is refused
    expect((await post('/admin/v1/books/entries', { ...body, amountKobo: 80_000 })).status).toBe(400)
  })

  it('the opening balance is fixed once the account has its first entry', async () => {
    const a = await account(10_000)
    const renamed = await put(`/admin/v1/books/accounts/${a.id}`, { name: unique('Renamed'), kind: 'bank', openingBalanceKobo: 20_000, note: '' })
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200)
    expect(renamed.body.openingBalanceKobo).toBe(20_000)
    await entry(a.id)
    const locked = await put(`/admin/v1/books/accounts/${a.id}`, { name: unique('Again'), kind: 'bank', openingBalanceKobo: 30_000, note: '' })
    expect(locked.status).toBe(400)
    expect(locked.body.error.fields).toMatchObject({ openingBalanceKobo: 'Fixed' })
    // Everything else may still change
    expect((await put(`/admin/v1/books/accounts/${a.id}`, { name: unique('Still'), kind: 'cash', openingBalanceKobo: 20_000, note: 'Moved to cash' })).status).toBe(200)
  })

  it('an archived account takes no new entries', async () => {
    const a = await account()
    expect((await post(`/admin/v1/books/accounts/${a.id}/archive`)).status).toBe(200)
    expect((await post('/admin/v1/books/entries', { accountId: a.id, direction: 'in', amountKobo: 500, category: 'other', occurredOn: today, note: 'Late entry', idempotencyKey: randomUUID() })).status).toBe(400)
  })

  it('names a raffle that exists, and refuses one that does not', async () => {
    const a = await account()
    const raffle = await createRaffle(db, { prizeName: 'Books Test Fridge' })
    const e = await entry(a.id, { direction: 'out', category: 'prize_purchase', raffleId: raffle.id, note: 'The fridge' })
    expect(e).toMatchObject({ raffleId: raffle.id, raffleName: 'Books Test Fridge' })
    expect((await post('/admin/v1/books/entries', { accountId: a.id, direction: 'out', amountKobo: 1, category: 'other', occurredOn: today, note: 'Ghost raffle', raffleId: randomUUID(), idempotencyKey: randomUUID() })).status).toBe(400)
  })
})

describe('transfers and voids', () => {
  it('a transfer is made only by the transfer route, as two legs', async () => {
    const from = await account(1_000_000)
    const to = await account(0, 'cash')
    const refused = await post('/admin/v1/books/entries', { accountId: from.id, direction: 'out', amountKobo: 500, category: 'transfer', occurredOn: today, note: 'Sneaky transfer', idempotencyKey: randomUUID() })
    expect(refused.status).toBe(400)
    const key = randomUUID()
    const body = { fromAccountId: from.id, toAccountId: to.id, amountKobo: 400_000, occurredOn: today, note: 'Cash for the office', idempotencyKey: key }
    const t = await post('/admin/v1/books/transfers', body)
    expect(t.status, JSON.stringify(t.body)).toBe(201)
    const legs = t.body.entries as BookEntry[]
    expect(legs).toHaveLength(2)
    expect(new Set(legs.map((l) => l.transferGroupId)).size).toBe(1)
    expect(legs.map((l) => `${l.accountId}:${l.direction}`).sort()).toEqual([`${from.id}:out`, `${to.id}:in`].sort())
    // Pressed twice: the same two legs
    const again = await post('/admin/v1/books/transfers', body)
    expect(again.status).toBe(200)
    expect((again.body.entries as BookEntry[]).map((l) => l.id).sort()).toEqual(legs.map((l) => l.id).sort())
    expect((await balanceOf(from.id))?.balanceKobo).toBe(600_000)
    expect((await balanceOf(to.id))?.balanceKobo).toBe(400_000)
    expect((await post('/admin/v1/books/transfers', { ...body, idempotencyKey: randomUUID(), toAccountId: from.id })).status).toBe(400)
  })

  it('voiding one leg of a transfer voids both, with the reason; an entry is voided once', async () => {
    const from = await account(1_000_000)
    const to = await account()
    const t = await post('/admin/v1/books/transfers', { fromAccountId: from.id, toAccountId: to.id, amountKobo: 250_000, occurredOn: today, note: 'Wrong account', idempotencyKey: randomUUID() })
    const legs = t.body.entries as BookEntry[]
    const inLeg = legs.find((l) => l.direction === 'in') as BookEntry
    const v = await post(`/admin/v1/books/entries/${inLeg.id}/void`, { reason: 'Entered on the wrong account' })
    expect(v.status, JSON.stringify(v.body)).toBe(200)
    expect(v.body.entries).toHaveLength(2)
    for (const e of v.body.entries as BookEntry[]) expect(e).toMatchObject({ voidReason: 'Entered on the wrong account', voidedBy: 'Books finance' })
    expect((await balanceOf(from.id))?.balanceKobo).toBe(1_000_000)
    expect((await balanceOf(to.id))?.balanceKobo).toBe(0)
    expect((await post(`/admin/v1/books/entries/${legs[0]!.id}/void`, { reason: 'Again, just in case' })).status).toBe(400)
    // The rows are still there, voided, never deleted
    expect(await db.select().from(bookEntries).where(eq(bookEntries.transferGroupId, inLeg.transferGroupId as string))).toHaveLength(2)
  })

  it('the database refuses any other change to an entry', async () => {
    const a = await account()
    const e = await entry(a.id)
    await expect(db.update(bookEntries).set({ amountKobo: 1 }).where(eq(bookEntries.id, e.id))).rejects.toThrow()
    await expect(db.delete(bookEntries).where(eq(bookEntries.id, e.id))).rejects.toThrow()
  })
})

describe('lists, summary and export', () => {
  it('pages the entries of an account, newest day first', async () => {
    const a = await account()
    const yesterday = lagosDay(Date.now() - 86_400_000)
    const ids = [(await entry(a.id, { occurredOn: yesterday })).id, (await entry(a.id)).id, (await entry(a.id)).id]
    const page1 = await get(`/admin/v1/books/entries?account=${a.id}&limit=2`)
    expect(page1.status, JSON.stringify(page1.body)).toBe(200)
    expect(page1.body.items).toHaveLength(2)
    expect(page1.body.nextCursor).toBeTruthy()
    const page2 = await get(`/admin/v1/books/entries?account=${a.id}&limit=2&cursor=${encodeURIComponent(page1.body.nextCursor)}`)
    expect(page2.body.items).toHaveLength(1)
    expect(page2.body.nextCursor).toBeNull()
    expect(page2.body.items[0].id).toBe(ids[0])
    expect([...page1.body.items, ...page2.body.items].map((e: BookEntry) => e.id).sort()).toEqual([...ids].sort())
  })

  it('the summary leaves transfers and voided entries out and shows sales settlements on their own line', async () => {
    const day = '2026-01-15'
    const a = await account(0)
    const b = await account(0, 'processor')
    await entry(b.id, { occurredOn: day, amountKobo: 3_000_000_000, category: 'sales_settlement', note: 'Paystack payout' })
    await entry(a.id, { occurredOn: day, direction: 'out', amountKobo: 700_000, category: 'marketing', note: 'Flyers' })
    const voided = await entry(a.id, { occurredOn: day, amountKobo: 999, category: 'other', note: 'A mistake' })
    await post(`/admin/v1/books/entries/${voided.id}/void`, { reason: 'Typed by mistake' })
    await post('/admin/v1/books/transfers', { fromAccountId: b.id, toAccountId: a.id, amountKobo: 1_000_000, occurredOn: day, note: 'Payout to the bank', idempotencyKey: randomUUID() })
    const s = (await get(`/admin/v1/books/summary?from=${day}&to=${day}`)).body as BooksSummary
    expect(s).toMatchObject({ inKobo: 3_000_000_000, outKobo: 700_000, netKobo: 3_000_000_000 - 700_000, salesSettlementKobo: 3_000_000_000, transfersKobo: 1_000_000 })
    expect(s.byCategory.find((c) => c.category === 'transfer' as never)).toBeUndefined()
    const accA = s.byAccount.find((x) => x.accountId === a.id)
    expect(accA).toMatchObject({ inKobo: 1_000_000, outKobo: 700_000, balanceKobo: 300_000 })
    expect((await get('/admin/v1/books/summary?from=2026-02-01&to=2026-01-01')).status).toBe(400)
  })

  it('exports a CSV with naira amounts, voided rows marked, and formulas defused', async () => {
    const day = '2026-01-20'
    const a = await account()
    await entry(a.id, { occurredOn: day, amountKobo: 2_500_000_001, note: '=HYPERLINK("http://x")', counterparty: 'Ade, Bello & "Sons"' })
    const res = await get(`/admin/v1/books/export.csv?from=${day}&to=${day}`)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/text\/csv/)
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="books-from-2026-01-20-to-2026-01-20\.csv"/)
    const text = res.text.replace(/^﻿/, '')
    const [header, ...lines] = text.trim().split('\r\n')
    expect(header).toMatch(/^Date,Account,Direction,Amount \(NGN\),Category/)
    const line = lines.find((l) => l.includes('25000000.01')) as string
    expect(line).toBeDefined()
    expect(line).toContain(`"'=HYPERLINK(""http://x"")"`)
    expect(line).toContain('"Ade, Bello & ""Sons"""')
  })
})
