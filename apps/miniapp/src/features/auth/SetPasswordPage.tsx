import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W1b fills it in; see apps/miniapp/ROUTES.md).
 * /set-password (signed in). An account from Telegram with no password yet (profile.hasPassword false): api.setFirstPassword, then store.refreshProfile().
 */
export function SetPasswordPage() {
  return <ScreenPlaceholder title="Choose a password" />
}
