/** The LIVE or TEST pill on the sign-in and reset pages (envLabel.ts says what it reads) */
import { cn } from '@/components/ui/cn'
import { env } from '@/services/env'
import { envLabel } from './envLabel'

export function EnvBadge({ className }: { className?: string }) {
  return (
    <p
      className={cn(
        'mx-auto inline-block rounded-full px-2.5 py-0.5 text-[11px] font-bold tracking-wide',
        env.isProduction ? 'bg-black text-white' : 'border border-black/30',
        className,
      )}
    >
      {envLabel()}
    </p>
  )
}
