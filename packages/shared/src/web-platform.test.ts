/**
 * The pure helpers of the web platform contract (spec sections 1 to 4 and 8):
 * passwords, sign-in names, masking, SMS pages, top-up maths, referral links,
 * provider checks, roles, and the broadcast body's rules.
 */
import { describe, expect, it } from 'vitest'
import { broadcastBody, webLoginVerifyBody } from './admin-schemas'
import {
  ADMIN_PERMISSIONS,
  DEFAULT_ROLES,
  PERMISSION_CATALOGUE,
  SUPER_ONLY_PERMISSIONS,
  alertAckBody,
  bookEntryBody,
  roleKeyFromName,
} from './admin-web'
import { API_ERROR_CODES } from './errors'
import { FEATURES } from './features'
import {
  isMarketing,
  isTermiiBaseUrl,
  paystackKeyMode,
  paystackKeyProblem,
  termiiConfig,
  zeptomailConfig,
} from './messaging'
import { COMMON_PASSWORDS, PASSWORD_MAX, PASSWORD_MIN, validatePassword } from './password'
import { parseReferralPath, referralLink, telegramReferralLink } from './referral'
import { profilePatchBody } from './schemas'
import { SMS_MAX_CHARS, gsmSafe, smsInfo, smsUnits } from './sms'
import { topupBody } from './topup'
import { isTopupReference, packageFor, paystackChannelsFor, topupBaseRaffs, topupBonusRaffs, topupOutcome, topupQuote } from './topup-math'
import { maskEmail, maskIdentifier, maskPhone, normalizeEmail, parseIdentifier, validateIdentifier } from './validation'
import { CODE_INVALID_MESSAGE, LOGIN_LOCK, isChallenge, loginLockedMessage, loginBody, signupStartBody } from './web-auth'

/** Any valid uuid (the shared package has no node or DOM types, so no crypto.randomUUID here) */
const UUID = '6f1c2b0e-8a2d-4c3e-9b1a-0d2e3f4a5b6c'

describe('passwords', () => {
  it('needs 8 to 200 characters', () => {
    expect(validatePassword('a'.repeat(PASSWORD_MIN - 1))).toMatch(/at least 8/)
    expect(validatePassword('Tr0ub4dor&3')).toBeNull()
    expect(validatePassword('x'.repeat(PASSWORD_MAX + 1))).toMatch(/at most 200/)
  })

  it('refuses about 200 common passwords, in any case', () => {
    expect(COMMON_PASSWORDS.size).toBeGreaterThanOrEqual(190)
    expect(validatePassword('password')).toMatch(/too easy/)
    expect(validatePassword('PASSWORD')).toMatch(/too easy/)
    expect(validatePassword('12345678')).toMatch(/too easy/)
    for (const p of COMMON_PASSWORDS) if (p.length >= PASSWORD_MIN) expect(validatePassword(p)).toMatch(/too easy/)
  })

  it('refuses the sign-in name in any of its forms', () => {
    const phone = '+2348031234567'
    for (const typed of ['+2348031234567', '2348031234567', '08031234567', '8031234567']) {
      expect(validatePassword(typed, phone)).toMatch(/cannot be your phone/)
    }
    expect(validatePassword('ada.obi@example.com', 'Ada.Obi@example.com')).toMatch(/cannot be your phone/)
    expect(validatePassword('ada.obi.raffles', 'ada.obi@example.com')).toBeNull()
  })
})

describe('sign-in names', () => {
  it('reads a phone or an email from one field', () => {
    expect(parseIdentifier('0803 123 4567')).toEqual({ kind: 'phone', value: '+2348031234567' })
    expect(parseIdentifier('  Ada@Example.COM ')).toEqual({ kind: 'email', value: 'ada@example.com' })
    expect(parseIdentifier('ada@')).toBeNull()
    expect(parseIdentifier('12345')).toBeNull()
    expect(parseIdentifier('')).toBeNull()
  })

  it('says what is wrong', () => {
    expect(validateIdentifier('')).toMatch(/phone number or email/)
    expect(validateIdentifier('ada@nowhere')).toMatch(/email/)
    expect(validateIdentifier('0803')).toMatch(/Nigerian number/)
    expect(validateIdentifier('08031234567')).toBeNull()
  })

  it('normalises emails and refuses overlong ones', () => {
    expect(normalizeEmail(' A@B.CO ')).toBe('a@b.co')
    expect(normalizeEmail(`${'a'.repeat(250)}@b.co`)).toBeNull()
  })

  it('masks enough to recognise, not enough to learn', () => {
    expect(maskPhone('+2348031234567')).toBe('+234 803 *** 4567')
    expect(maskEmail('ada.obi@example.com')).toBe('a***i@example.com')
    expect(maskEmail('al@example.com')).toBe('a***@example.com')
    expect(maskIdentifier({ kind: 'phone', value: '+2348031234567' })).not.toContain('123')
  })
})

describe('SMS pages', () => {
  it('counts GSM-7 at 160, then 153 a page', () => {
    expect(smsInfo('')).toMatchObject({ pages: 0, encoding: 'gsm7' })
    expect(smsInfo('a'.repeat(160)).pages).toBe(1)
    expect(smsInfo('a'.repeat(161)).pages).toBe(2)
    expect(smsInfo('a'.repeat(SMS_MAX_CHARS)).pages).toBe(3)
  })

  it('counts extension characters twice', () => {
    expect(smsInfo('{}').length).toBe(4)
  })

  it('switches to 70 a page for anything outside the alphabet, and says which character', () => {
    const info = smsInfo('Pay ₦500 now')
    expect(info).toMatchObject({ encoding: 'ucs2', perPage: 70, pages: 1, nonGsm: '₦' })
    expect(smsInfo('₦'.repeat(71)).pages).toBe(2)
  })

  it('gsmSafe swaps the usual culprits so a naira amount stays one page', () => {
    expect(smsInfo(gsmSafe('Pay ₦500 – “now”')).encoding).toBe('gsm7')
    expect(smsUnits('a'.repeat(200), 10)).toBe(20)
  })
})

describe('top-up maths', () => {
  const terms = {
    nairaPerRaffKobo: 1_000,
    packages: [
      { naira: 5_000, bonusPercent: 5, label: 'Popular' },
      { naira: 5_000, bonusPercent: 10, label: 'Better' },
      { naira: 25_000, bonusPercent: 40, label: 'Too generous' },
    ],
    minNaira: 500,
    maxNaira: 500_000,
  }

  it('floors base Raffs and bonus, bonus capped at 15 percent', () => {
    expect(topupBaseRaffs(1_005, 1_000)).toBe(100)
    expect(topupBaseRaffs(-1, 1_000)).toBe(0)
    expect(topupBonusRaffs(99, 10)).toBe(9)
    expect(topupBonusRaffs(100, 40)).toBe(15)
  })

  it('gives a package bonus only to an amount equal to it, the larger percent winning', () => {
    expect(packageFor(5_000, terms.packages)?.label).toBe('Better')
    expect(packageFor(5_001, terms.packages)).toBeNull()
    expect(topupQuote(5_000, terms)).toMatchObject({ ok: true, baseRaffs: 500, bonusRaffs: 50, raffs: 550, packageLabel: 'Better' })
    expect(topupQuote(25_000, terms)).toMatchObject({ ok: true, bonusPercent: 15, bonusRaffs: 375 })
    expect(topupQuote(6_000, terms)).toMatchObject({ ok: true, bonusRaffs: 0, packageLabel: null })
  })

  it('refuses amounts outside the limits or not whole', () => {
    expect(topupQuote(499, terms)).toMatchObject({ ok: false, reason: 'below_min' })
    expect(topupQuote(500_001, terms)).toMatchObject({ ok: false, reason: 'above_max' })
    expect(topupQuote(1_000.5, terms)).toMatchObject({ ok: false, reason: 'not_whole' })
    expect(topupQuote(500, { ...terms, nairaPerRaffKobo: 60_000 })).toMatchObject({ ok: false, reason: 'too_small' })
  })

  it('knows a reference and maps order states to what the player sees', () => {
    expect(isTopupReference(`rw_${'a'.repeat(32)}`)).toBe(true)
    expect(isTopupReference(`rw_${'A'.repeat(32)}`)).toBe(false)
    expect(isTopupReference('T123')).toBe(false)
    expect(topupOutcome('pending')).toBe('confirming')
    expect(topupOutcome('paid')).toBe('credited')
    expect(topupOutcome('flagged')).toBe('review')
    expect(topupOutcome('resolved_refunded')).toBe('refunded')
    expect(paystackChannelsFor('transfer')).toEqual(['bank_transfer'])
  })

  it('topupBody takes whole naira and an idempotency key', () => {
    const ok = topupBody.safeParse({ naira: 5_000, method: 'transfer', idempotencyKey: UUID, rateId: UUID })
    expect(ok.success).toBe(true)
    expect(topupBody.safeParse({ naira: 50.5, method: 'transfer', idempotencyKey: UUID, rateId: UUID }).success).toBe(false)
  })
})

describe('referral links', () => {
  it('points at the web app, with or without a trailing slash', () => {
    expect(referralLink('https://app.example.com/', 'ABC234')).toBe('https://app.example.com/r/ABC234')
    expect(referralLink('https://app.example.com', 'ABC234')).toBe('https://app.example.com/r/ABC234')
    expect(telegramReferralLink('@raffwin_bot', 'ABC234')).toBe('https://t.me/raffwin_bot?start=ref_ABC234')
  })

  it('reads a code back from /r/<code>', () => {
    expect(parseReferralPath('/r/abcd2345')).toBe('ABCD2345')
    expect(parseReferralPath('/r/ABCD2345/')).toBe('ABCD2345')
    // Not a code: 0, 1, I and O are never in one
    expect(parseReferralPath('/r/ABCD2310')).toBeNull()
    expect(parseReferralPath('/r/')).toBeNull()
    expect(parseReferralPath('/x/ABC234')).toBeNull()
  })
})

describe('providers', () => {
  it('accepts only https termii.com addresses for Termii', () => {
    expect(isTermiiBaseUrl('https://v3.api.termii.com')).toBe(true)
    expect(isTermiiBaseUrl('https://api.ng.termii.com/')).toBe(true)
    expect(isTermiiBaseUrl('http://v3.api.termii.com')).toBe(false)
    expect(isTermiiBaseUrl('https://termii.com.evil.example')).toBe(false)
    expect(isTermiiBaseUrl('https://evil.example/termii.com')).toBe(false)
    expect(isTermiiBaseUrl('https://user@v3.api.termii.com')).toBe(false)
    expect(isTermiiBaseUrl('https://v3.api.termii.com:8443')).toBe(false)
    expect(termiiConfig.parse({})).toEqual({ baseUrl: 'https://v3.api.termii.com', senderId: 'N-Alert', channel: 'dnd' })
  })

  it('accepts only the ZeptoMail data centres', () => {
    expect(zeptomailConfig.safeParse({ host: 'api.zeptomail.eu' }).success).toBe(true)
    expect(zeptomailConfig.safeParse({ host: 'mail.example.com' }).success).toBe(false)
  })

  it('reads the Paystack key mode and refuses the wrong mode per environment', () => {
    expect(paystackKeyMode('sk_live_abc')).toBe('live')
    expect(paystackKeyMode('sk_test_abc')).toBe('test')
    expect(paystackKeyMode('pk_live_abc')).toBeNull()
    expect(paystackKeyProblem('sk_test_abc', 'production')).toMatch(/live key/)
    expect(paystackKeyProblem('sk_live_abc', 'staging')).toMatch(/test key/)
    expect(paystackKeyProblem('sk_live_abc', 'production')).toBeNull()
    expect(paystackKeyProblem('sk_test_abc', 'development')).toBeNull()
  })

  it('counts reminders and new-raffle alerts as marketing, and broadcast reminders of draws too', () => {
    expect(isMarketing('reminder', false)).toBe(true)
    expect(isMarketing('raffle_won', false)).toBe(false)
    expect(isMarketing('raffle_soon', false)).toBe(false)
    expect(isMarketing('raffle_soon', true)).toBe(true)
  })
})

describe('roles and permissions', () => {
  it('has unique permission keys, the super-only ones among them', () => {
    expect(new Set(ADMIN_PERMISSIONS).size).toBe(PERMISSION_CATALOGUE.length)
    expect([...SUPER_ONLY_PERMISSIONS].sort()).toEqual(['admins.manage', 'integrations.manage', 'roles.manage'])
  })

  it('seeds five roles; only the super admin holds the super-only permissions and every permission', () => {
    expect(DEFAULT_ROLES.map((r) => r.key)).toEqual(['super_admin', 'raffle_manager', 'finance', 'support', 'viewer'])
    const superAdmin = DEFAULT_ROLES.find((r) => r.key === 'super_admin')
    expect(superAdmin?.isSystem).toBe(true)
    expect([...(superAdmin?.permissions ?? [])].sort()).toEqual([...ADMIN_PERMISSIONS].sort())
    for (const r of DEFAULT_ROLES.filter((x) => x.key !== 'super_admin')) {
      expect(r.isSystem).toBe(false)
      for (const p of SUPER_ONLY_PERMISSIONS) expect(r.permissions).not.toContain(p)
      for (const p of r.permissions) expect(ADMIN_PERMISSIONS).toContain(p)
    }
    const finance = DEFAULT_ROLES.find((r) => r.key === 'finance')
    expect(finance?.permissions).toEqual(expect.arrayContaining(['payments.read', 'books.read', 'books.write', 'alerts.receive']))
  })

  it('makes a key from a name', () => {
    expect(roleKeyFromName('  Night shift! ')).toBe('night_shift')
    expect(roleKeyFromName('***')).toBe('')
  })
})

describe('request bodies', () => {
  const audience = { type: 'all' as const }

  it('broadcastBody defaults to Telegram for old clients', () => {
    const b = broadcastBody.parse({ text: 'Hello all', audience })
    expect(b.channels).toEqual(['telegram'])
    expect(b.claimLink).toBe(false)
  })

  it('broadcastBody needs the SMS text and email subject for those channels', () => {
    const r = broadcastBody.safeParse({ text: 'Hello all', audience, channels: ['sms', 'email'] })
    expect(r.success).toBe(false)
    const paths = r.success ? [] : r.error.issues.map((i) => i.path.join('.'))
    expect(paths).toEqual(expect.arrayContaining(['smsText', 'emailSubject']))
    expect(broadcastBody.safeParse({ text: 'Hello all', audience, channels: ['sms'], smsText: 'x'.repeat(SMS_MAX_CHARS + 1) }).success).toBe(false)
    expect(broadcastBody.safeParse({ text: 'Hello all', audience, channels: ['inapp', 'inapp'] }).success).toBe(false)
  })

  it('broadcastBody sends account links only by Telegram on its own', () => {
    expect(broadcastBody.safeParse({ text: 'Claim', audience, channels: ['telegram'], claimLink: true }).success).toBe(true)
    expect(broadcastBody.safeParse({ text: 'Claim', audience, channels: ['telegram', 'inapp'], claimLink: true }).success).toBe(false)
  })

  it('webLoginVerifyBody takes a code or a recovery code, not both', () => {
    const challengeId = UUID
    expect(webLoginVerifyBody.safeParse({ challengeId, code: '123456' }).success).toBe(true)
    const rc = webLoginVerifyBody.parse({ challengeId, recoveryCode: 'abcde-12345' })
    expect(rc.recoveryCode).toBe('ABCDE12345')
    expect(webLoginVerifyBody.safeParse({ challengeId }).success).toBe(false)
    expect(webLoginVerifyBody.safeParse({ challengeId, code: '123456', recoveryCode: 'ABCDE12345' }).success).toBe(false)
  })

  it('the profile patch no longer takes an email or a phone', () => {
    expect(profilePatchBody.safeParse({ fullName: 'Ada Obi' }).success).toBe(true)
    expect(profilePatchBody.safeParse({ email: 'a@b.co' }).success).toBe(false)
    expect(profilePatchBody.safeParse({ phone: '08031234567' }).success).toBe(false)
  })

  it('sign-up checks the identifier; sign-in takes any text', () => {
    const s = signupStartBody.safeParse({ identifier: '0803 123 4567', password: 'a-long-enough-passphrase', fullName: 'Ada Obi' })
    expect(s.success).toBe(true)
    // Checked here, normalised by the server (lib/identifier.ts) with the same parser
    expect(s.success && parseIdentifier(s.data.identifier)?.value).toBe('+2348031234567')
    expect(signupStartBody.safeParse({ identifier: 'not a phone', password: 'a-long-enough-passphrase', fullName: 'Ada Obi' }).success).toBe(false)
    // Sign-in takes any text: what is not a known phone or email fails as LOGIN_FAILED, saying nothing more
    expect(loginBody.safeParse({ identifier: 'nobody', password: 'x' }).success).toBe(true)
    expect(loginBody.safeParse({ identifier: '', password: 'x' }).success).toBe(false)
  })

  it('alert acknowledgements and book entries are checked', () => {
    expect(alertAckBody.safeParse({ note: 'ok' }).success).toBe(false)
    expect(alertAckBody.safeParse({ note: 'Refunded by bank' }).success).toBe(true)
    expect(bookEntryBody.safeParse({}).success).toBe(false)
  })
})

describe('copy', () => {
  it('feature text no longer talks about the bot or Telegram', () => {
    for (const f of Object.values(FEATURES)) {
      const words = [f.name, f.description, 'announce' in f ? (f.announce ?? '') : ''].join(' ')
      expect(words).not.toMatch(/\bbot\b|Telegram/i)
    }
  })

  it('messages a player may see carry no em dashes', () => {
    expect(CODE_INVALID_MESSAGE).not.toContain('\u2014')
    expect(loginLockedMessage(15)).not.toContain('\u2014')
    expect(LOGIN_LOCK.perIpFailures).toBe(5)
  })

  it('every new error code is listed', () => {
    for (const code of ['LOGIN_FAILED', 'CODE_INVALID', 'CONTACT_IN_USE', 'TOTP_REQUIRED']) expect(API_ERROR_CODES).toContain(code)
  })

  it('isChallenge tells a second step from a session', () => {
    expect(isChallenge({ challengeId: 'x', expiresAt: 1, sentTo: 'a***' } as never)).toBe(true)
    expect(isChallenge({ accessToken: 't', accessTokenExpiresAt: 1 } as never)).toBe(false)
  })
})
