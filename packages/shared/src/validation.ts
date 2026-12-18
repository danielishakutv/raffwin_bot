/**
 * Field rules shared by the sign-up form and the API. Each validator returns
 * the message to show, or null when the value is acceptable.
 */
import { normalizeNigerianPhone } from './phone'

export const USERNAME_RE = /^[a-z0-9_]{3,20}$/
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

export function validateFullName(value: string): string | null {
  const v = value.trim()
  if (v.length < 3) return 'Enter your full name'
  if (!/\s/.test(v)) return 'Add your surname too, e.g. Ada Obi'
  if (v.length > 60) return 'That name is a bit long (60 characters max)'
  return null
}

export function validateUsername(value: string): string | null {
  const v = value.trim().toLowerCase()
  if (v.length < 3) return 'At least 3 characters'
  if (v.length > 20) return '20 characters max'
  if (!USERNAME_RE.test(v)) return 'Only letters, numbers and underscores'
  return null
}

export function validatePhone(value: string): string | null {
  if (!value.trim()) return 'Enter your phone number'
  if (!normalizeNigerianPhone(value)) return 'Enter a valid Nigerian number, e.g. 0803 123 4567'
  return null
}

export function validateEmail(value: string): string | null {
  const v = value.trim()
  if (!v) return 'Enter your email address'
  if (!EMAIL_RE.test(v)) return 'That email does not look right'
  return null
}

export function validateRequired(value: string, label: string): string | null {
  return value.trim() ? null : `Enter ${label}`
}

/* ----------------------------------------------------------------------------
 * Sign-in names (spec 1.1 and 1.4): a player signs in with a Nigerian phone
 * number or an email address. One field takes either; it is an email when it
 * contains an @, otherwise a phone number.
 * -------------------------------------------------------------------------- */

export type IdentifierKind = 'phone' | 'email'

export interface Identifier {
  kind: IdentifierKind
  /** As stored: E.164 (+234...) for a phone, trimmed lower-case for an email */
  value: string
}

/** Longest address accepted anywhere (RFC 5321) */
export const EMAIL_MAX = 254

/** Trimmed and lower-case, or null when it is not an address we can use */
export function normalizeEmail(raw: string): string | null {
  const v = raw.trim().toLowerCase()
  if (!v || v.length > EMAIL_MAX || !EMAIL_RE.test(v)) return null
  return v
}

/** What was typed into the "phone or email" field, normalised; null when it is neither */
export function parseIdentifier(raw: string): Identifier | null {
  const v = raw.trim()
  if (!v) return null
  if (v.includes('@')) {
    const email = normalizeEmail(v)
    return email ? { kind: 'email', value: email } : null
  }
  const phone = normalizeNigerianPhone(v)
  return phone ? { kind: 'phone', value: phone } : null
}

/** The message for the "phone or email" field, or null when it is usable */
export function validateIdentifier(raw: string): string | null {
  const v = raw.trim()
  if (!v) return 'Enter your phone number or email'
  if (parseIdentifier(v)) return null
  return v.includes('@') ? 'That email does not look right' : 'Enter a valid Nigerian number, e.g. 0803 123 4567, or an email'
}

/** +2348031234567 -> "+234 803 *** 4567": enough to recognise your own number, not enough to learn someone else's */
export function maskPhone(e164: string): string {
  const m = /^\+234(\d{3})\d{3}(\d{4})$/.exec(e164)
  if (m) return `+234 ${m[1]} *** ${m[2]}`
  const digits = e164.replace(/\D/g, '')
  return digits.length > 4 ? `***${digits.slice(-4)}` : '***'
}

/** ada.obi@example.com -> "a***i@example.com"; a one or two letter name shows only its first letter */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@')
  if (at < 1) return '***'
  const local = email.slice(0, at)
  const domain = email.slice(at + 1)
  const shown = local.length > 2 ? `${local[0]}***${local[local.length - 1]}` : `${local[0]}***`
  return `${shown}@${domain}`
}

/** The "we sent a code to ..." form of a phone or an email */
export function maskIdentifier(id: Identifier): string {
  return id.kind === 'phone' ? maskPhone(id.value) : maskEmail(id.value)
}
