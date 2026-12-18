import { describe, expect, it } from 'vitest'
import { localExpiry } from './tokenExpiry'

/** An unsigned token shaped like the API's (HS256 JWT with iat and exp); only the payload is read */
function tokenWith(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.sig`
}

describe('localExpiry', () => {
  const serverNow = 1_800_000_000_000
  const iat = Math.floor(serverNow / 1000)
  const session = { accessToken: tokenWith({ sub: 'u', sid: 's', iat, exp: iat + 900 }), accessTokenExpiresAt: (iat + 900) * 1000 }

  it('a phone clock 20 minutes fast still gets the full 15 minutes', () => {
    const phoneNow = serverNow + 20 * 60_000
    expect(localExpiry(session, phoneNow)).toBe(phoneNow + 900_000)
    // Before the fix the expiry was the server time, already 5 minutes in the past on this phone
    expect(session.accessTokenExpiresAt).toBeLessThan(phoneNow)
  })

  it('a phone clock that is right gets the server expiry', () => {
    expect(localExpiry(session, serverNow)).toBe(session.accessTokenExpiresAt)
  })

  it('a phone clock that is slow counts from its own now', () => {
    const phoneNow = serverNow - 10 * 60_000
    expect(localExpiry(session, phoneNow)).toBe(phoneNow + 900_000)
  })

  it('falls back to the server expiry when the token cannot be read and the expiry is still ahead', () => {
    expect(localExpiry({ accessToken: 'opaque', accessTokenExpiresAt: serverNow + 900_000 }, serverNow)).toBe(serverNow + 900_000)
  })

  it('never answers an expiry already past: an unreadable token on a fast clock gets one minute', () => {
    const phoneNow = serverNow + 20 * 60_000
    expect(localExpiry({ accessToken: 'opaque', accessTokenExpiresAt: serverNow + 900_000 }, phoneNow)).toBe(phoneNow + 60_000)
  })

  it('ignores a lifetime that cannot be ours', () => {
    const odd = { accessToken: tokenWith({ iat, exp: iat + 90 * 24 * 3600 }), accessTokenExpiresAt: serverNow + 900_000 }
    expect(localExpiry(odd, serverNow)).toBe(serverNow + 900_000)
  })
})
