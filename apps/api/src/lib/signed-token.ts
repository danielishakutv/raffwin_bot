/**
 * Short signed tokens for links that must work without signing in (spec 3.4:
 * the unsubscribe link in a marketing email). HMAC-SHA256 with JWT_SECRET and
 * a purpose label, so a token made for one purpose never verifies for another.
 *
 *   token = <payload base64url>.<mac base64url, 22 chars>
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

function mac(secret: string, purpose: string, payload: string): Buffer {
  return createHmac('sha256', secret).update(`${purpose}\n${payload}`).digest().subarray(0, 16)
}

export function signToken(secret: string, purpose: string, payload: string): string {
  const body = Buffer.from(payload, 'utf8').toString('base64url')
  return `${body}.${mac(secret, purpose, body).toString('base64url')}`
}

/** The payload, or null when the token is malformed or was not signed by us for this purpose */
export function verifyToken(secret: string, purpose: string, token: string): string | null {
  if (token.length > 512) return null
  const dot = token.indexOf('.')
  if (dot < 1 || dot !== token.lastIndexOf('.')) return null
  const body = token.slice(0, dot)
  const given = Buffer.from(token.slice(dot + 1), 'base64url')
  const want = mac(secret, purpose, body)
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null
  return Buffer.from(body, 'base64url').toString('utf8')
}

/** The unsubscribe link token: names the player only */
export const UNSUBSCRIBE_PURPOSE = 'unsubscribe'
