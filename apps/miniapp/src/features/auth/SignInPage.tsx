import { ScreenPlaceholder } from '@/components/ui/ScreenPlaceholder'

/**
 * PLACEHOLDER (package W1b fills it in; see apps/miniapp/ROUTES.md).
 * /signin. Phone or email plus password (api.signIn), then store.afterSignIn() and go to ?next= or /. Shows store.authNotice once. Part of the first paint: no framer-motion, no draw show, no sound engine.
 */
export function SignInPage() {
  return <ScreenPlaceholder title="Sign in" />
}
