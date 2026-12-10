/**
 * The rate on the front page (GET /api/rate): for everyone, no sign-in; the
 * game is asked at most about once a minute; while the game cannot be
 * reached the last rate shows until its hour ends, then a plain message,
 * never an old number.
 */
import { describe, expect, it } from 'vitest'
import { testBuyApp } from './helpers'

const { http, clock, main } = await testBuyApp()

describe('the rate for everyone', () => {
  it('shows this hour\'s rate and the packages without signing in, and nothing about the game', async () => {
    const res = await http.get('/api/rate')
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body).toEqual({
      nairaPerRaff: 10,
      validUntil: main.rate.validUntil,
      packages: main.sales.packages,
      minNaira: 500,
      maxNaira: 500_000,
    })
    expect(JSON.stringify(res.body)).not.toMatch(/127\.0\.0\.1|internal|http/i)
    expect(res.headers['set-cookie']).toBeUndefined()
  })

  it('asks the game once a minute at most, however many people open the page', async () => {
    const before = main.calls.rate
    await Promise.all([http.get('/api/rate'), http.get('/api/rate'), http.get('/api/rate')])
    expect(main.calls.rate).toBe(before)
    clock.advance(2)
    await Promise.all([http.get('/api/rate'), http.get('/api/rate')])
    expect(main.calls.rate).toBe(before + 1)
  })

  it('keeps showing the last rate while the game is down, until its hour ends; then says so', async () => {
    main.setMode('down')
    clock.advance(2)
    const during = await http.get('/api/rate')
    expect(during.status).toBe(200)
    expect(during.body.nairaPerRaff).toBe(10)

    clock.advance(60)
    const after = await http.get('/api/rate')
    expect(after.status).toBe(503)
    expect(after.body.error.code).toBe('UNAVAILABLE')
    expect(after.body.error.message).not.toMatch(/http|127|internal/i)

    main.setMode('up')
    clock.advance(1)
    expect((await http.get('/api/rate')).status).toBe(200)
  })
})
