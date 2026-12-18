import { WifiOff } from 'lucide-react'
import { useOnline } from '@/hooks/useOnline'
import { useAppStore } from '@/store/useAppStore'

/**
 * One line at the top while Raffle Win cannot be reached (docs/WEB-APP-SPEC.md
 * 5.2 and 8.1.4): the device is offline, the live poll failed twice in a row,
 * or loading the account failed and is being retried. It names which, so
 * "nothing is updating" never has to be guessed at.
 */
export function OfflineBanner() {
  const online = useOnline()
  const liveError = useAppStore((s) => s.liveError)
  const bootError = useAppStore((s) => s.bootError)
  const auth = useAppStore((s) => s.auth)

  let message: string | null = null
  if (!online) message = 'You are offline. Raffle Win catches up by itself when you reconnect.'
  else if (liveError) message = `Live updates paused: ${liveError} Retrying.`
  else if (bootError && auth !== 'signed_out') message = `${bootError} Trying again.`
  if (!message) return null

  return (
    <p
      role="status"
      className="fixed inset-x-0 top-0 z-30 mx-auto flex max-w-[520px] items-center justify-center gap-2 bg-sun px-4 pb-1.5 text-center text-[12px] font-semibold text-ink"
      style={{ paddingTop: 'calc(var(--safe-top) + 6px)' }}
    >
      <WifiOff size={14} aria-hidden className="shrink-0" />
      <span>{message}</span>
    </p>
  )
}
