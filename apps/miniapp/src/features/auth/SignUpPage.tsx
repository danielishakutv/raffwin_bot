import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W1b fills it in; see apps/miniapp/ROUTES.md).
 * /signup. Name, phone or email, password; ref from services/referral.ts readReferralCode(); api.startSignup, then /verify with the Challenge. Part of the first paint: no framer-motion, no draw show, no sound engine.
 */
export function SignUpPage() {
  return <ScreenPlaceholder title="Create your account" />
}
