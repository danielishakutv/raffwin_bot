/**
 * The signed-in player's own account (docs/WEB-APP-SPEC.md 1.4 and 8.1.9 to
 * 8.1.11): adding or changing a phone or email with a code, passwords, and the
 * list of signed-in devices.
 */
import type { Profile } from '@/data/types'
import type {
  AccountSession,
  AuthSession,
  Challenge,
  ContactStartBody,
  ContactVerifyBody,
  PasswordChangeBody,
  PasswordFirstBody,
} from '@raffwin/shared/web-auth'
import { isChallenge } from '@raffwin/shared'
import { adoptSession, call } from './session'

/** POST /v1/account/contact/start: add or change the phone or the email; needs the current password */
export function startContactChange(body: ContactStartBody): Promise<Challenge> {
  return call<Challenge>('POST', '/v1/account/contact/start', body)
}

/** POST /v1/account/contact/verify: the code proves the contact; the profile comes back updated */
export function verifyContactChange(body: ContactVerifyBody): Promise<Profile> {
  return call<Profile>('POST', '/v1/account/contact/verify', body)
}

/** POST /v1/account/password: every other session of the account is signed out; this one stays */
export function changePassword(body: PasswordChangeBody): Promise<void> {
  return call<void>('POST', '/v1/account/password', body)
}

/**
 * POST /v1/account/password/first: an account from Telegram sets its first
 * password. A session (adopted here), or a Challenge when a phone or email must
 * be verified first (finished with auth.ts verifySignup).
 */
export async function setFirstPassword(body: PasswordFirstBody): Promise<AuthSession | Challenge> {
  const result = await call<AuthSession | Challenge>('POST', '/v1/account/password/first', body)
  if (!isChallenge(result)) adoptSession(result)
  return result
}

/** GET /v1/account/sessions: this player's signed-in devices */
export function listSessions(): Promise<AccountSession[]> {
  return call<AccountSession[]>('GET', '/v1/account/sessions')
}

/** POST /v1/account/sessions/:id/revoke: signs that device out */
export function revokeSession(id: string): Promise<void> {
  return call<void>('POST', `/v1/account/sessions/${encodeURIComponent(id)}/revoke`)
}
