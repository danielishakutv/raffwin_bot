import { Bell } from 'lucide-react'
import { Link } from 'react-router-dom'
import { cn } from '@/components/ui/cn'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'

/**
 * The inbox bell for the screen headers (docs/WEB-APP-SPEC.md 3.4 and 5.4).
 * The unread count arrives with every live poll (LiveSnapshot.unreadInbox),
 * so the dot appears within seconds of a new message without a request of
 * its own; the inbox screen corrects it at once when messages are read.
 */
export function InboxBell({ className }: { className?: string }) {
  const unread = useAppStore((s) => s.unreadInbox)
  const label = unread > 0 ? `Inbox, ${unread} unread ${unread === 1 ? 'message' : 'messages'}` : 'Inbox'
  return (
    <Link
      to="/inbox"
      aria-label={label}
      onClick={() => {
        sound.play('click')
        haptics.select()
      }}
      className={cn('tap relative flex items-center justify-center rounded-full glass text-cloud', className)}
    >
      <Bell size={20} aria-hidden />
      {unread > 0 && (
        // A number, not only a colour, so the dot means something without colour vision
        <span
          aria-hidden
          className="nums absolute -right-0.5 -top-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-pill bg-magenta px-1 text-[11px] font-extrabold leading-none text-white ring-2 ring-ink"
        >
          {unread > 99 ? '99+' : unread}
        </span>
      )}
    </Link>
  )
}
