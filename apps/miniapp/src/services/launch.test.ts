import { describe, expect, it } from 'vitest'
import { readLaunchAddress, telegramNameOf } from './launch'

const INIT_RAW = 'query_id=AAH&user=%7B%22id%22%3A42%2C%22first_name%22%3A%22Ada%22%2C%22username%22%3A%22ada_o%22%7D&auth_date=1766000000&hash=abc'
const INIT = encodeURIComponent(INIT_RAW)

describe('readLaunchAddress', () => {
  it('takes Telegram launch data from the root fragment and clears the address', () => {
    const r = readLaunchAddress(`https://raffwin.com.ng/#tgWebAppData=${INIT}&tgWebAppVersion=8.0`)
    expect(r.telegramInitData).toBe(INIT_RAW)
    expect(r.replaceWith).toBe('/')
    expect(r.linkToken).toBeNull()
  })

  it('takes Telegram launch data placed after a #/path with "?" and keeps it out of the query', () => {
    const r = readLaunchAddress(`https://raffwin.com.ng/#/wallet?tgWebAppData=${INIT}&tgWebAppVersion=8.0&tgWebAppPlatform=android`)
    expect(r.telegramInitData).toBe(INIT_RAW)
    expect(r.replaceWith).toBe('/wallet')
  })

  it('takes Telegram launch data placed after a #/path with "&" and keeps the path clean', () => {
    const r = readLaunchAddress(`https://raffwin.com.ng/#/raffles/abc&tgWebAppData=${INIT}&tgWebAppVersion=8.0`)
    expect(r.telegramInitData).toBe(INIT_RAW)
    expect(r.replaceWith).toBe('/raffles/abc')
  })

  it('still merges ordinary parameters of an old #/path link into the query', () => {
    const r = readLaunchAddress('https://raffwin.com.ng/?y=2#/raffles/abc?x=1')
    expect(r.replaceWith).toBe('/raffles/abc?y=2&x=1')
    expect(r.telegramInitData).toBeNull()
  })

  it('keeps ordinary parameters next to Telegram ones on a #/path link', () => {
    const r = readLaunchAddress(`https://raffwin.com.ng/#/wallet?tab=history&tgWebAppData=${INIT}`)
    expect(r.replaceWith).toBe('/wallet?tab=history')
    expect(r.telegramInitData).toBe(INIT_RAW)
  })

  it('takes a one-time #t= token and keeps the path and query', () => {
    const r = readLaunchAddress('https://raffwin.com.ng/claim?source=bot#t=tok123')
    expect(r.linkToken).toBe('tok123')
    expect(r.replaceWith).toBe('/claim?source=bot')
  })

  it('leaves an address with no fragment, or an unrelated one, alone', () => {
    expect(readLaunchAddress('https://raffwin.com.ng/wallet').replaceWith).toBeNull()
    expect(readLaunchAddress('https://raffwin.com.ng/#').replaceWith).toBeNull()
    expect(readLaunchAddress('https://raffwin.com.ng/#section').replaceWith).toBeNull()
  })

  it('treats an empty tgWebAppData as none', () => {
    expect(readLaunchAddress('https://raffwin.com.ng/#tgWebAppData=').telegramInitData).toBeNull()
  })
})

describe('telegramNameOf', () => {
  it('prefers the username', () => {
    expect(telegramNameOf(INIT_RAW)).toBe('@ada_o')
  })
  it('falls back to the full name', () => {
    const data = `user=${encodeURIComponent(JSON.stringify({ id: 1, first_name: 'Ada', last_name: 'Obi' }))}&hash=x`
    expect(telegramNameOf(data)).toBe('Ada Obi')
  })
  it('answers null when there is no readable user', () => {
    expect(telegramNameOf('hash=x')).toBeNull()
    expect(telegramNameOf('user=%7Bnot-json')).toBeNull()
  })
})
