import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W2 fills it in; see apps/miniapp/ROUTES.md).
 * /profile/security (signed in). Phone and email with the code flow (api.startContactChange, api.verifyContactChange, store.setProfile), api.changePassword, api.listSessions, api.revokeSession. Spec 5.4.
 */
export function SecurityPage() {
  return <ScreenPlaceholder title="Security" />
}
