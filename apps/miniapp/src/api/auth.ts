/**
 * Signing up, signing in, codes, password reset and account claims
 * (docs/WEB-APP-SPEC.md 1.4, 1.5 and 8.1). Every function that opens a session
 * adopts it here (access token in memory, the signed-in flag set; the refresh
 * token arrived in the same response's httpOnly cookie). The screen then calls
 * the store's afterSignIn() to load the player's data.
 *
 * Request bodies are typed from @raffwin/shared/web-auth with `import type`
 * only, so zod never reaches the sign-in screens' bundle.
 */
import type {
  AuthSession,
  Challenge,
  ClaimCheck,
  ClaimCheckBody,
  ClaimCompleteBody,
  CodeResendBody,
  LoginBody,
  ResetStartBody,
  ResetVerifyBody,
  SignupStartBody,
  SignupVerifyBody,
  SignupVerifyResult,
  TelegramAuthResult,
} from '@raffwin/shared/web-auth'
import { isChallenge } from '@raffwin/shared'
import { adoptSession, publicCall } from './session'

/** POST /v1/auth/signup/start: answered the same way whether or not the phone or email already has an account */
export function startSignup(body: SignupStartBody): Promise<Challenge> {
  return publicCall<Challenge>('POST', '/v1/auth/signup/start', body)
}

/**
 * POST /v1/auth/signup/verify: finishes a sign-up, a same-phone claim of an old
 * Telegram account (claimed: true), or a claim that had to verify a contact first.
 */
export async function verifySignup(body: SignupVerifyBody): Promise<SignupVerifyResult> {
  const result = await publicCall<SignupVerifyResult>('POST', '/v1/auth/signup/verify', body)
  adoptSession(result)
  return result
}

/** POST /v1/auth/code/resend: works from Challenge.resendAt, at most 3 sends per challenge */
export function resendCode(body: CodeResendBody): Promise<Challenge> {
  return publicCall<Challenge>('POST', '/v1/auth/code/resend', body)
}

/** POST /v1/auth/login. A refusal is LOGIN_FAILED with a sentence to show as it is. */
export async function signIn(body: LoginBody): Promise<AuthSession> {
  const session = await publicCall<AuthSession>('POST', '/v1/auth/login', body)
  adoptSession(session)
  return session
}

/** POST /v1/auth/reset/start: always a Challenge, known identifier or not */
export function startReset(body: ResetStartBody): Promise<Challenge> {
  return publicCall<Challenge>('POST', '/v1/auth/reset/start', body)
}

/** POST /v1/auth/reset/verify: sets the new password, signs out every other device, signs in here */
export async function verifyReset(body: ResetVerifyBody): Promise<AuthSession> {
  const session = await publicCall<AuthSession>('POST', '/v1/auth/reset/verify', body)
  adoptSession(session)
  return session
}

/** POST /v1/auth/claim/check: whose account a link from the old bot is for (the token comes from takeLinkToken()) */
export function checkClaim(body: ClaimCheckBody): Promise<ClaimCheck> {
  return publicCall<ClaimCheck>('POST', '/v1/auth/claim/check', body)
}

/**
 * POST /v1/auth/claim/complete: a session, or a Challenge when the account has
 * no verified phone or email yet (the claim then finishes in verifySignup).
 */
export async function completeClaim(body: ClaimCompleteBody): Promise<AuthSession | Challenge> {
  const result = await publicCall<AuthSession | Challenge>('POST', '/v1/auth/claim/complete', body)
  if (!isChallenge(result)) adoptSession(result)
  return result
}

/**
 * POST /v1/auth/telegram: the page was opened inside Telegram (#tgWebAppData,
 * captured at boot by services/launch.ts). Legacy accounts only;
 * needsPassword: true means "ask for a password next" (account.ts setFirstPassword).
 */
export async function signInWithTelegram(initData: string): Promise<TelegramAuthResult> {
  const result = await publicCall<TelegramAuthResult>('POST', '/v1/auth/telegram', { initData })
  adoptSession(result)
  return result
}
