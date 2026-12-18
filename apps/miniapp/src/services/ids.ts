/**
 * A fresh idempotency key (a version 4 UUID), for one confirmation of an
 * action that moves money or sends messages; reused on a retry of the same
 * press. crypto.randomUUID exists only on secure pages (https, localhost) and
 * in Safari 15.4+ and Chrome 92+; on anything else it is missing and calling
 * it during render would blank the whole app. getRandomValues works
 * everywhere the app runs, so it is the fallback.
 */
export function newKey(): string {
  const c = globalThis.crypto
  if (typeof c.randomUUID === 'function') return c.randomUUID()
  const b = c.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
