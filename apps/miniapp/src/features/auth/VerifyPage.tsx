import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W1b fills it in; see apps/miniapp/ROUTES.md).
 * /verify. The 6-digit code for a Challenge (sign-up, claim contact); api.verifySignup, api.resendCode; then store.afterSignIn().
 */
export function VerifyPage() {
  return <ScreenPlaceholder title="Enter your code" />
}
