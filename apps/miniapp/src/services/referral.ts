/**
 * The referral code a visitor arrived with (https://<app>/r/<code>, spec 1.7):
 * kept in localStorage for 30 days and sent as `ref` with the sign-up. An
 * unknown or stale code is simply dropped; the server also ignores unknown ones.
 */
import { isReferralCode, REFERRAL_KEEP_DAYS, REFERRAL_STORAGE_KEY } from '@raffwin/shared'

const KEEP_MS = REFERRAL_KEEP_DAYS * 24 * 60 * 60 * 1000

/** Keeps the code; false when it is not a referral code at all */
export function storeReferralCode(code: string): boolean {
  const clean = code.trim().toUpperCase()
  if (!isReferralCode(clean)) return false
  try {
    localStorage.setItem(REFERRAL_STORAGE_KEY, JSON.stringify({ code: clean, until: Date.now() + KEEP_MS }))
    return true
  } catch (error) {
    // Storage blocked: the visitor can still sign up, just without the referral
    console.warn('[referral] could not keep the referral code', error)
    return false
  }
}

/** The kept code, or null when there is none or it is older than 30 days */
export function readReferralCode(): string | null {
  try {
    const raw = localStorage.getItem(REFERRAL_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { code?: unknown; until?: unknown }
    if (typeof parsed.code !== 'string' || typeof parsed.until !== 'number' || parsed.until < Date.now() || !isReferralCode(parsed.code)) {
      localStorage.removeItem(REFERRAL_STORAGE_KEY)
      return null
    }
    return parsed.code
  } catch (error) {
    console.warn('[referral] the kept referral code is unreadable; ignoring it', error)
    return null
  }
}

/** Forgets the code (after a sign-up that used it) */
export function clearReferralCode(): void {
  try {
    localStorage.removeItem(REFERRAL_STORAGE_KEY)
  } catch (error) {
    console.warn('[referral] could not forget the referral code', error)
  }
}
