import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W2 fills it in; see apps/miniapp/ROUTES.md).
 * /wallet/topup (signed in). api.getTopupOptions, api.startTopup, then location.assign(authorizationUrl). Spec 5.3 and 8.2.
 */
export function TopupPage() {
  return <ScreenPlaceholder title="Add Raffs" />
}
