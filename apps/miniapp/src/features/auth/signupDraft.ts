/**
 * What links the sign-up form to the code screen.
 *
 * The draft lives in memory only (never in storage: it holds the password),
 * so "Use a different number" on the code screen returns to a filled-in form
 * instead of an empty one. It is emptied once the account exists.
 */
import type { Challenge } from '@raffwin/shared'
import type { ContactKind } from './ui'

export const signupDraft: { fullName: string; kind: ContactKind; identifier: string; password: string } = {
  fullName: '',
  kind: 'phone',
  identifier: '',
  password: '',
}

export function clearSignupDraft(): void {
  Object.assign(signupDraft, { fullName: '', kind: 'phone', identifier: '', password: '' })
}

/** The router state /signup hands to /verify (kept in the history entry, so a reload of /verify still works) */
export interface VerifyState {
  challenge: Challenge
  /** The page to open once signed in (?next= of the sign-up), or null for home */
  next: string | null
}
