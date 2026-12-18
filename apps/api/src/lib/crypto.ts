import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { REFERRAL_CODE_ALPHABET, REFERRAL_CODE_LENGTH } from '@raffwin/shared'

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** IPs are never stored raw: a salted hash still groups repeats from one source. */
export function hashIp(ip: string | undefined, salt: string): string | null {
  if (!ip) return null
  return sha256Hex(`${salt}:${ip}`).slice(0, 32)
}

/** The first four groups of an IPv6 address, normalised ("2001:db8:0:1"); null for IPv4 and IPv4-mapped */
export function ipv6Prefix64(ip: string | undefined): string | null {
  const addr = (ip ?? '').split('%')[0] ?? ''
  if (isIP(addr) !== 6 || /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(addr)) return null
  const [head = '', tail] = addr.split('::')
  const h = head ? head.split(':') : []
  let groups = h
  if (tail !== undefined) {
    const t = tail ? tail.split(':') : []
    // A dotted IPv4 tail fills two groups
    const used = h.length + t.length + (addr.includes('.') ? 1 : 0)
    groups = [...h, ...Array<string>(8 - used).fill('0'), ...t]
  }
  return groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':')
}

/**
 * The caller's address as every per-connection limit counts it (requestMeta's
 * ipHash): an IPv4 address whole, an IPv6 address by its /64. A home or phone
 * connection owns at least a /64 and can give each request a new address in
 * it, so counting full IPv6 addresses would let one client start a fresh count
 * every time (AUTH-3). express-rate-limit groups IPv6 too (by /56).
 */
export function hashClientIp(ip: string | undefined, salt: string): string | null {
  const prefix = ipv6Prefix64(ip)
  return prefix ? hashIp(`${prefix}::/64`, salt) : hashIp(ip, salt)
}

/** Opaque refresh token: 32 random bytes, base64url (43 characters). */
export function newRefreshToken(): string {
  return randomBytes(32).toString('base64url')
}

export function newReferralCode(): string {
  let code = ''
  for (let i = 0; i < REFERRAL_CODE_LENGTH; i += 1) {
    code += REFERRAL_CODE_ALPHABET[randomInt(REFERRAL_CODE_ALPHABET.length)]
  }
  return code
}

/** A one-time code: 6 digits, uniform, leading zeros kept (spec 1.4) */
export function newOneTimeCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

/**
 * How a one-time code is stored: bound to its challenge row, so a hash cannot
 * be replayed against another challenge. Same form as the admin sign-in codes.
 */
export function oneTimeCodeHash(challengeId: string, code: string): string {
  return sha256Hex(`${challengeId}:${code}`)
}

/** Constant-time comparison of two hex digests of the same algorithm */
export function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}

/** An opaque single-use token for a link (claim links, admin email resets): 32 random bytes, base64url */
export function newLinkToken(): string {
  return randomBytes(32).toString('base64url')
}
