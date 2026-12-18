import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W1b fills it in; see apps/miniapp/ROUTES.md).
 * /reset. api.startReset, then the code and a new password with api.verifyReset; then store.afterSignIn().
 */
export function ResetPage() {
  return <ScreenPlaceholder title="Reset your password" />
}
