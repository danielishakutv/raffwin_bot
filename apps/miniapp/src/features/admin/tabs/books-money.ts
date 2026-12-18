/**
 * Money as the Books take it (spec 4.3, 8.4.7): naira typed with up to two
 * decimals, sent as whole kobo. Integer kobo throughout, so 0.1 + 0.2 never
 * becomes a wrong balance.
 */

/** "12,345.6" -> 1234560; null when it is not an amount. allowNegative for an opening balance (an overdraft). */
export function nairaToKobo(text: string, allowNegative = false): number | null {
  const t = text.replace(/[,\s₦]/g, '')
  const m = (allowNegative ? /^(-?)(\d+)(?:\.(\d{1,2}))?$/ : /^()(\d+)(?:\.(\d{1,2}))?$/).exec(t)
  if (!m) return null
  const kobo = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0') || 0)
  if (!Number.isSafeInteger(kobo)) return null
  return m[1] === '-' ? -kobo : kobo
}

/** 1234560 -> "₦12,345.60" */
export function koboNaira(kobo: number): string {
  const sign = kobo < 0 ? '-' : ''
  return `${sign}₦${(Math.abs(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** 1234560 -> "12345.60", for putting a stored amount back in a box */
export function koboText(kobo: number): string {
  return (kobo / 100).toFixed(2)
}

/** Today in Lagos as YYYY-MM-DD: the Books' days are Lagos days */
export function lagosToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
}

/** An ISO time as its Lagos day, YYYY-MM-DD (Finance periods start as times, the Books take days) */
export function lagosDay(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso))
}

/** A fresh idempotency key. randomUUID needs a secure page (https or localhost), which the admin always is; the fallback covers old browsers. */
export function newKey(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
