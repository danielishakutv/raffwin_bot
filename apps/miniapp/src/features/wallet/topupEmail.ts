/**
 * The "confirm your email" step of the top-up screen (docs/WEB-APP-SPEC.md
 * 8.2.9). Paystack is given the player's own confirmed email and nothing
 * else, so a player with none confirms one here, once: the address, their
 * password, then the 6-digit code sent to it, through the same contact-change
 * routes as Settings (saved on the account). After that every top-up goes
 * straight to Paystack.
 *
 * The pure decisions live here so they can be tested without a browser.
 */
import { AUTH_MESSAGES } from '@raffwin/shared'
import type { TopupOptions } from '@raffwin/shared/topup'
import type { Problem } from '@/features/auth/problems'
import { formatNaira } from '@/services/format'

export const EMAIL_STEP = {
  title: 'Confirm your email',
  why: 'Paystack sends your payment receipt to your email. Confirm it once and we will not ask again.',
  /** Email codes cannot be sent right now (the email provider is down or not set up) */
  unavailable: 'We cannot send email codes right now, so your email cannot be confirmed yet. Please try again later.',
  sendLabel: 'Send code',
} as const

/** Whether the screen shows the step in place of Pay: buying is on and this player has no confirmed email */
export function showsEmailStep(o: Pick<TopupOptions, 'enabled' | 'needsEmail'>): boolean {
  return o.enabled && o.needsEmail
}

/**
 * A refusal from sending the code, as this step shows it. The server's
 * "email is not available" sentence was written for sign-up and offers the
 * phone instead; here a phone does not help, so it says to try again later.
 * Every other refusal (no password yet, too many codes, a bad address) is
 * shown as the server said it.
 */
export function emailStepProblem(p: Problem): Problem {
  if (p.code === 'NOT_READY' && p.message === AUTH_MESSAGES.emailUnavailable) return { ...p, message: EMAIL_STEP.unavailable }
  return p
}

/** The code step's button: it pays as well when an amount is chosen */
export function confirmAndPayLabel(naira: number | null): string {
  return naira ? `Confirm and pay ${formatNaira(naira)}` : 'Confirm my email'
}

/**
 * What the screen does once the email is confirmed and the options are read
 * again: pay at once with the amount and way to pay already chosen ('pay'),
 * or leave Pay to the player ('choose': nothing is chosen yet, or a new hour
 * changed the price meanwhile, so they see the new amount before paying), or
 * do nothing more ('stop': the options could not be read, buying went off,
 * or the server still asks for an email; the screen then shows why).
 *
 * `shownRateId` is the price the player chose at; `chosen` is true when an
 * amount within the limits and a way to pay are picked.
 */
export function afterEmailConfirmed(
  fresh: (Pick<TopupOptions, 'enabled' | 'needsEmail'> & { rate: { id: string } }) | null,
  { chosen, shownRateId }: { chosen: boolean; shownRateId: string | null },
): 'pay' | 'choose' | 'stop' {
  if (!fresh || !fresh.enabled || fresh.needsEmail) return 'stop'
  return chosen && fresh.rate.id === shownRateId ? 'pay' : 'choose'
}
