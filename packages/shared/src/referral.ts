/**
 * Referral programme rules (docs/ARCHITECTURE.md section 7).
 * Single level. The referrer earns 10% of the Raffs spent on every entry their
 * referred user makes, floored to a whole Raff, paid in Raffs only.
 */

export const REFERRAL_PERCENT = 10

/** Raffs the referrer earns for an entry that cost `raffsSpent`. */
export function referralEarning(raffsSpent: number): number {
  if (!Number.isFinite(raffsSpent) || raffsSpent <= 0) return 0
  return Math.floor((Math.floor(raffsSpent) * REFERRAL_PERCENT) / 100)
}

/** No 0/O, 1/I/L: codes get read aloud and typed from screenshots. */
export const REFERRAL_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
export const REFERRAL_CODE_LENGTH = 8
export const REFERRAL_CODE_RE = new RegExp(`^[${REFERRAL_CODE_ALPHABET}]{${REFERRAL_CODE_LENGTH}}$`)

export function isReferralCode(value: string): boolean {
  return REFERRAL_CODE_RE.test(value)
}

export type StartParam = { kind: 'referral'; code: string } | { kind: 'raffle'; raffleId: string }

/**
 * Parses Telegram's start_param (`startapp=` on the Mini App link, `start=`
 * on the bot link). Unknown or malformed values return null, never throw:
 * the link came from somebody else's message.
 */
export function parseStartParam(raw: string | null | undefined): StartParam | null {
  if (!raw || raw.length > 64 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null
  if (raw.startsWith('ref_')) {
    const code = raw.slice(4).toUpperCase()
    return isReferralCode(code) ? { kind: 'referral', code } : null
  }
  if (raw.startsWith('raffle_')) {
    const raffleId = raw.slice(7)
    return raffleId ? { kind: 'raffle', raffleId } : null
  }
  return null
}

/**
 * The invite link players share: https://<app>/r/<code>. The app stores the
 * code for 30 days and sends it as `ref` at sign-up (spec 1.7).
 * `publicAppUrl` is the app's own address (PUBLIC_APP_URL), with or without a
 * trailing slash.
 */
export function referralLink(publicAppUrl: string, code: string): string {
  return `${publicAppUrl.replace(/\/+$/, '')}/r/${code}`
}

/** The code in a /r/<code> path, upper-cased; null when it is not a referral code */
export function parseReferralPath(path: string): string | null {
  const m = /^\/r\/([A-Za-z0-9]{1,32})\/?$/.exec(path)
  if (!m || !m[1]) return null
  const code = m[1].toUpperCase()
  return isReferralCode(code) ? code : null
}

/**
 * The old invite link through the bot (https://t.me/<bot>?start=ref_<code>).
 * Still understood: the bot answers it with the web link carrying the same
 * code. Only used where no public app address is configured.
 */
export function telegramReferralLink(botUsername: string, code: string): string {
  return `https://t.me/${botUsername.replace(/^@/, '')}?start=ref_${code}`
}
