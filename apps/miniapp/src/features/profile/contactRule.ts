/**
 * The phone rule of docs/WEB-APP-SPEC.md 8.1.14, as the app reads it before
 * asking the server: entering a raffle (when the require_phone_for_entry
 * switch is on), sending Raffs and saving KYC need a verified phone. While
 * phone codes are not available (GET /v1/public/config says signup.phone is
 * false) a verified email does the same job, so an email account is never
 * stuck in front of a phone form that cannot send a code.
 *
 * This only decides whether to open the add-phone sheet before the request.
 * The server makes the same check and answers PHONE_REQUIRED, which opens the
 * same sheet in place, so a stale answer here costs one round trip, never a
 * wrong result.
 */
import type { PublicConfig } from '@raffwin/shared'
import type { Profile } from '@/data/types'
import { usePublicConfig } from '@/features/auth/form'
import { useAppStore } from '@/store/useAppStore'

export function phoneRequirementMet(profile: Pick<Profile, 'phone' | 'phoneVerified' | 'emailVerified'> | null, config: PublicConfig | null): boolean {
  if (!profile) return false
  if (profile.phoneVerified && profile.phone) return true
  // Only a definite "phone codes are off" lets the email stand in; an unknown config asks for the phone
  return config?.signup.phone === false && profile.emailVerified
}

/** True when this player's contact already satisfies the phone checks */
export function usePhoneRequirementMet(): boolean {
  const config = usePublicConfig()
  const profile = useAppStore((s) => s.profile)
  return phoneRequirementMet(profile, config)
}
