/**
 * Accounts and sessions on the web (docs/WEB-APP-SPEC.md section 1 and 8.1):
 * every request body the player auth routes accept (zod), plus everything in
 * web-auth-core.ts (constants and response shapes, no zod). Import from
 * '@raffwin/shared/web-auth'. web-auth-core is also exported from the package
 * root, so a first-paint screen that only needs a constant or a type (or the
 * zod-free validators in validation.ts and password.ts) never bundles zod.
 *
 * Times in these shapes are epoch milliseconds, like the access token expiry
 * always was.
 */
import { z } from 'zod'
import { PASSWORD_MAX, validatePassword } from './password'
import { validateFullName, validateIdentifier } from './validation'

export * from './web-auth-core'

/* Fields ----------------------------------------------------------------------- */

function rule(validate: (value: string) => string | null) {
  return (value: string, ctx: z.RefinementCtx) => {
    const message = validate(value)
    if (message) ctx.addIssue({ code: 'custom', message })
  }
}

/** Phone or email, as typed. The server parses it with parseIdentifier (validation.ts). */
const identifier = z.string().trim().min(1, 'Enter your phone number or email').max(254).superRefine(rule(validateIdentifier))

/**
 * A password being SET. Trimmed, as every sign-in trims: a space picked up by a
 * phone keyboard must not make the right password wrong later.
 */
const newPassword = z
  .string()
  .max(PASSWORD_MAX + 50)
  .transform((v) => v.trim())
  .superRefine(rule((v) => validatePassword(v)))

/** A password being CHECKED: no rule but a sane length, so an old password is never refused for its shape */
const givenPassword = z
  .string()
  .max(PASSWORD_MAX + 50)
  .transform((v) => v.trim())
  .pipe(z.string().min(1, 'Enter your password'))

const fullName = z
  .string()
  .max(120)
  .superRefine(rule(validateFullName))
  .transform((v) => v.trim())

const challengeId = z.string().uuid()
const code = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code')

/** A claim or reset token: 32 random bytes, base64url (43 characters) */
const linkToken = z
  .string()
  .trim()
  .min(30)
  .max(100)
  .regex(/^[A-Za-z0-9_-]+$/)

/** Refuses a password that is the sign-in name itself (the rule that needs both fields) */
function notTheIdentifier<T extends { password: string; identifier?: string | undefined }>(v: T, ctx: z.RefinementCtx): void {
  if (!v.identifier) return
  const message = validatePassword(v.password, v.identifier)
  if (message) ctx.addIssue({ code: 'custom', path: ['password'], message })
}

/* Request bodies ----------------------------------------------------------------- */

/** POST /v1/auth/signup/start */
export const signupStartBody = z
  .object({
    identifier,
    password: newPassword,
    fullName,
    /** The referral code the visitor arrived with (/r/<code>); an unknown one is ignored, never an error */
    ref: z.string().trim().max(32).optional(),
  })
  .superRefine(notTheIdentifier)

/** POST /v1/auth/signup/verify: finishes a sign-up, a same-phone claim, or a claim that had to verify a contact */
export const signupVerifyBody = z.object({ challengeId, code })

/** POST /v1/auth/code/resend */
export const codeResendBody = z.object({ challengeId })

/** POST /v1/auth/login */
export const loginBody = z.object({ identifier: z.string().trim().min(1, 'Enter your phone number or email').max(254), password: givenPassword })

/** POST /v1/auth/reset/start: answered the same way whether or not the identifier is known */
export const resetStartBody = z.object({ identifier })

/** POST /v1/auth/reset/verify */
export const resetVerifyBody = z.object({ challengeId, code, password: newPassword })

/** POST /v1/auth/claim/check: the token from https://<app>/claim#t=<token> (read from the fragment, never sent in a URL) */
export const claimCheckBody = z.object({ token: linkToken })

/** POST /v1/auth/claim/complete; `identifier` is required when the account has no verified phone or email yet */
export const claimCompleteBody = z.object({ token: linkToken, password: newPassword, identifier: identifier.optional() }).superRefine(notTheIdentifier)

/** POST /v1/account/contact/start: add or change the phone or the email; needs the current password */
export const contactStartBody = z.object({ identifier, password: givenPassword })

/** POST /v1/account/contact/verify */
export const contactVerifyBody = z.object({ challengeId, code })

/** POST /v1/account/password: every other session of the account is signed out */
export const passwordChangeBody = z
  .object({ current: givenPassword, next: newPassword })
  .refine((v) => v.current !== v.next, { message: 'Choose a password you have not just used', path: ['next'] })

/** POST /v1/account/password/first: a legacy Telegram account sets its first password */
export const passwordFirstBody = z.object({ password: newPassword, identifier: identifier.optional() }).superRefine(notTheIdentifier)

/** GET /v1/public/unsubscribe?u=<signed token> */
export const unsubscribeQuery = z.object({ u: z.string().min(20).max(400) })

export type SignupStartBody = z.infer<typeof signupStartBody>
export type SignupVerifyBody = z.infer<typeof signupVerifyBody>
export type CodeResendBody = z.infer<typeof codeResendBody>
export type LoginBody = z.infer<typeof loginBody>
export type ResetStartBody = z.infer<typeof resetStartBody>
export type ResetVerifyBody = z.infer<typeof resetVerifyBody>
export type ClaimCheckBody = z.infer<typeof claimCheckBody>
export type ClaimCompleteBody = z.infer<typeof claimCompleteBody>
export type ContactStartBody = z.infer<typeof contactStartBody>
export type ContactVerifyBody = z.infer<typeof contactVerifyBody>
export type PasswordChangeBody = z.infer<typeof passwordChangeBody>
export type PasswordFirstBody = z.infer<typeof passwordFirstBody>
