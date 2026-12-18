/**
 * The one email rule (validation.ts): every form that names one mailbox must
 * have one stored text, or users_email_key (unique on lower(email)) cannot
 * stop a second account. So only the plain form is accepted: an unquoted
 * ASCII local part, an LDH domain with an alphabetic TLD, no trailing dot.
 */
import { describe, expect, it } from 'vitest'
import { EMAIL_RE, normalizeEmail, parseIdentifier, validateEmail, validateIdentifier } from './validation'
import { signupStartBody } from './web-auth'

const LOCAL_64 = 'a'.repeat(64)
/** 64 + 1 + 189 = 254 characters */
const LONGEST = `${LOCAL_64}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.com`

describe('the email rule accepts the plain form', () => {
  it('trims and lower-cases what it accepts', () => {
    expect(normalizeEmail('  Ada.Obi+Raffles@Example.COM ')).toBe('ada.obi+raffles@example.com')
    expect(parseIdentifier('ADA@EXAMPLE.COM.NG')).toEqual({ kind: 'email', value: 'ada@example.com.ng' })
  })

  it('accepts the atext characters, subdomains, hyphens inside labels and a punycode domain', () => {
    for (const ok of [
      'ada@example.com',
      "o'neil@example.co.uk",
      'a_b-c@sub.example.ng',
      "#$&'*+/=?^_`{|}~-@example.com",
      'ada@my-mail.example.com',
      'ada@xn--bcher-kva.de',
      'ada@123.example.com',
      `${LOCAL_64}@example.com`,
      `ada@${'x'.repeat(63)}.com`,
      LONGEST,
    ]) {
      expect(normalizeEmail(ok), ok).toBe(ok.toLowerCase())
      expect(validateEmail(ok), ok).toBeNull()
      expect(validateIdentifier(ok), ok).toBeNull()
    }
    expect(LONGEST).toHaveLength(254)
  })
})

describe('the email rule refuses every other form of a mailbox', () => {
  const refused: Array<[string, string]> = [
    ['trailing dot on the domain', 'ada@example.com.'],
    ['quoted local part', '"ada"@example.com'],
    ['quoted local part with a dot', '"ada.obi"@example.com'],
    ['doubled dot in the local part', 'ada..obi@example.com'],
    ['leading dot in the local part', '.ada@example.com'],
    ['trailing dot in the local part', 'ada.@example.com'],
    ['no TLD', 'ada@localhost'],
    ['no TLD after a label', 'ada@example'],
    ['one-letter TLD', 'ada@example.c'],
    ['numeric TLD', 'ada@example.123'],
    ['punycode TLD', 'ada@example.xn--p1ai'],
    ['empty label', 'ada@example..com'],
    ['leading dot on the domain', 'ada@.example.com'],
    ['label starting with a hyphen', 'ada@-example.com'],
    ['label ending with a hyphen', 'ada@example-.com'],
    ['underscore in the domain', 'ada@exa_mple.com'],
    ['a space', 'ada obi@example.com'],
    ['two @', 'ada@@example.com'],
    ['an IP literal', 'ada@[127.0.0.1]'],
    ['a percent route to another mailbox', 'ada%example.com@relay.com'],
    ['a bang path to another mailbox', 'relay!ada@example.com'],
    ['local part over 64 characters', `${'a'.repeat(65)}@example.com`],
    ['label over 63 characters', `ada@${'x'.repeat(64)}.com`],
    ['address over 254 characters', `${LOCAL_64}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(58)}.com`],
  ]

  for (const [why, raw] of refused) {
    it(`refuses ${why}: ${raw.length > 40 ? `${raw.slice(0, 40)}...` : raw}`, () => {
      expect(normalizeEmail(raw)).toBeNull()
      expect(parseIdentifier(raw)).toBeNull()
      expect(EMAIL_RE.test(raw)).toBe(false)
      expect(validateEmail(raw)).toBe('That email does not look right')
      expect(validateIdentifier(raw)).toBe('That email does not look right')
      expect(signupStartBody.safeParse({ identifier: raw, password: 'Tr0ub4dor&3', fullName: 'Ada Obi' }).success).toBe(false)
    })
  }

  it('answers a full-width or small at sign with the plain-form message, not the phone one', () => {
    for (const raw of ['ada＠example.com', 'ada﹫example.com']) {
      expect(parseIdentifier(raw), raw).toBeNull()
      expect(validateIdentifier(raw), raw).toMatch(/plain form of your email address/)
    }
  })

  it('refuses a non-ASCII address and says to use the plain form, never converting it', () => {
    for (const raw of ['ada@bücher.de', 'adé@example.com', 'ada@例え.jp', 'ada@example.cоm' /* Cyrillic o */, 'ada​@example.com', 'Kada@example.com' /* Kelvin sign, lower-cases to k */]) {
      expect(normalizeEmail(raw), raw).toBeNull()
      expect(parseIdentifier(raw), raw).toBeNull()
      const plain = /plain form of your email address, with only English letters, digits and \. _ - \+/
      expect(validateEmail(raw), raw).toMatch(plain)
      expect(validateIdentifier(raw), raw).toMatch(plain)
      const parsed = signupStartBody.safeParse({ identifier: raw, password: 'Tr0ub4dor&3', fullName: 'Ada Obi' })
      expect(parsed.success).toBe(false)
      expect(parsed.error?.issues[0]?.message).toMatch(plain)
    }
  })
})
