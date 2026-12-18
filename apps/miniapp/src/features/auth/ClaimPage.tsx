import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W1b fills it in; see apps/miniapp/ROUTES.md).
 * /claim. The #t= token from services/launch.ts takeLinkToken(); api.checkClaim, api.completeClaim (a session, or a Challenge to verify first).
 */
export function ClaimPage() {
  return <ScreenPlaceholder title="Set up your account" />
}
