/**
 * The "confirm your email" step of the top-up screen: when it shows, what a
 * refusal from the email code says there, the button's words, and what the
 * screen does once the email is confirmed.
 */
import { describe, expect, it } from 'vitest'
import { AUTH_MESSAGES } from '@raffwin/shared'
import { NO_PROBLEM, type Problem } from '@/features/auth/problems'
import { EMAIL_STEP, afterEmailConfirmed, confirmAndPayLabel, emailStepProblem, showsEmailStep } from './topupEmail'

describe('showsEmailStep', () => {
  it('shows only while buying is on and this player has no confirmed email', () => {
    expect(showsEmailStep({ enabled: true, needsEmail: true })).toBe(true)
    expect(showsEmailStep({ enabled: true, needsEmail: false })).toBe(false)
    // Buying is off: the screen says so instead, and no email is asked for
    expect(showsEmailStep({ enabled: false, needsEmail: true })).toBe(false)
  })
})

describe('emailStepProblem', () => {
  it('says plainly that email codes are down and to try later, never "use your phone instead"', () => {
    const down: Problem = { code: 'NOT_READY', fields: {}, message: AUTH_MESSAGES.emailUnavailable }
    const shown = emailStepProblem(down)
    expect(shown.message).toBe(EMAIL_STEP.unavailable)
    expect(shown.message).toMatch(/try again later/i)
    expect(shown.message).not.toMatch(/phone/i)
    expect(shown.code).toBe('NOT_READY')
  })

  it('keeps every other refusal as the server said it', () => {
    const noPassword: Problem = { code: 'NOT_READY', fields: {}, message: 'Choose a password for your account first.' }
    expect(emailStepProblem(noPassword)).toEqual(noPassword)
    const limited: Problem = { code: 'RATE_LIMITED', fields: {}, message: 'Too many codes. Try again later.' }
    expect(emailStepProblem(limited)).toEqual(limited)
    const field: Problem = { code: 'INVALID_INPUT', fields: { identifier: 'Enter a valid email' }, message: null }
    expect(emailStepProblem(field)).toEqual(field)
    expect(emailStepProblem(NO_PROBLEM)).toEqual(NO_PROBLEM)
  })
})

describe('confirmAndPayLabel', () => {
  it('names the amount when one is chosen', () => {
    expect(confirmAndPayLabel(5000)).toBe('Confirm and pay ₦5,000')
  })
  it('just confirms the email while no amount is chosen yet', () => {
    expect(confirmAndPayLabel(null)).toBe('Confirm my email')
    expect(confirmAndPayLabel(0)).toBe('Confirm my email')
  })
})

describe('afterEmailConfirmed', () => {
  const rate = { id: 'rate-1' }
  const fresh = { enabled: true, needsEmail: false, rate }
  const chosen = { chosen: true, shownRateId: 'rate-1' }
  it('goes straight on to Paystack with the amount and way to pay already chosen', () => {
    expect(afterEmailConfirmed(fresh, chosen)).toBe('pay')
  })
  it('waits for the player when no amount or way to pay is chosen yet', () => {
    expect(afterEmailConfirmed(fresh, { chosen: false, shownRateId: 'rate-1' })).toBe('choose')
  })
  it('waits for the player when a new hour changed the price meanwhile, so they see the new amount first', () => {
    expect(afterEmailConfirmed({ ...fresh, rate: { id: 'rate-2' } }, chosen)).toBe('choose')
    expect(afterEmailConfirmed(fresh, { chosen: true, shownRateId: null })).toBe('choose')
  })
  it('does not pay when the new options could not be read, or still ask for an email, or buying went off', () => {
    expect(afterEmailConfirmed(null, chosen)).toBe('stop')
    expect(afterEmailConfirmed({ enabled: true, needsEmail: true, rate }, chosen)).toBe('stop')
    expect(afterEmailConfirmed({ enabled: false, needsEmail: false, rate }, chosen)).toBe('stop')
  })
})
