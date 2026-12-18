import { useAppStore } from '@/store/useAppStore'

/**
 * The page a signed-out visitor wanted, for ?next=. Only paths on this site
 * (one leading slash, not "//host") are ever used, so a crafted link cannot
 * send someone elsewhere after they sign in.
 */
export function safeNext(next: string | null): string | null {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return null
  return next
}

/** Where / sends a signed-in player whose account is loaded */
export function useSignedInHome(): string {
  const needsPassword = useAppStore((s) => s.profile?.hasPassword === false)
  const onboardingComplete = useAppStore((s) => s.onboardingComplete)
  if (needsPassword) return '/set-password'
  return onboardingComplete ? '/home' : '/onboarding'
}
