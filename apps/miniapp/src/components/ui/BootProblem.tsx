import { useAppStore } from '@/store/useAppStore'

/**
 * Why boot could not finish, with "Try again". Boot also retries by itself
 * (spec 8.1.4 keeps the session through network trouble). When the refusal
 * will not cure itself (the account is suspended, or the server refused the
 * session request twice running), "Sign out" is offered too, so the player
 * is never stuck on this screen with no way to another account. Part of the
 * first paint (the splash uses it): no framer-motion, CSS only.
 */
export function BootProblem({ message }: { message: string }) {
  const booting = useAppStore((s) => s.booting)
  const boot = useAppStore((s) => s.boot)
  const canSignOut = useAppStore((s) => s.bootCanSignOut)
  const signOut = useAppStore((s) => s.signOut)
  return (
    <div role="alert" className="flex flex-col items-center gap-3">
      <p className="max-w-[320px] text-[14px] text-coral">{message}</p>
      <button
        type="button"
        disabled={booting}
        onClick={() => void boot()}
        className="tap rounded-field surface-2 px-5 font-display font-bold text-cloud disabled:opacity-60"
      >
        Try again
      </button>
      {canSignOut && (
        <button
          type="button"
          disabled={booting}
          onClick={() => void signOut()}
          className="tap rounded-field px-5 font-display font-bold text-mist underline-offset-4 hover:text-cloud hover:underline disabled:opacity-60"
        >
          Sign out
        </button>
      )}
    </div>
  )
}
