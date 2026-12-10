import { Eye, EyeOff } from 'lucide-react'
import { AnimatedNumber } from './AnimatedNumber'
import { cn } from './cn'
import { useBalanceHidden } from '@/hooks/useBalanceHidden'
import { haptics } from '@/services/haptics'
import { useAppStore } from '@/store/useAppStore'

/**
 * The player's own Raffs balance, which they can hide from people looking at
 * their screen. One switch for the whole app (the eye next to any balance),
 * remembered on this device. Hidden shows dots, never a blank: a blank would
 * read as "no balance" or "still loading".
 */
export function BalanceAmount({ value, className, countUpOnMount }: { value: number; className?: string; countUpOnMount?: boolean }) {
  const hidden = useBalanceHidden()
  if (hidden) {
    return (
      <span className={cn('tracking-[0.12em]', className)} aria-label="Balance hidden">
        ••••
      </span>
    )
  }
  return <AnimatedNumber value={value} className={className} countUpOnMount={countUpOnMount} />
}

/** The eye button: shows or hides every balance in the app. */
export function BalanceToggle({ className, size = 18 }: { className?: string; size?: number }) {
  const hidden = useBalanceHidden()
  const setHidden = useAppStore((s) => s.setHideBalance)
  return (
    <button
      type="button"
      aria-label={hidden ? 'Show balance' : 'Hide balance'}
      aria-pressed={hidden}
      title={hidden ? 'Show balance' : 'Hide balance'}
      onClick={() => {
        setHidden(!hidden)
        haptics.select()
      }}
      className={cn('tap inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full', className)}
    >
      {hidden ? <EyeOff size={size} /> : <Eye size={size} />}
    </button>
  )
}
