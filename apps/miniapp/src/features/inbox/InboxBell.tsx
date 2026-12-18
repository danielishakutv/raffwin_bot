import { useEffect } from 'react'
import { Bell } from 'lucide-react'
import { Link } from 'react-router-dom'
import { getInbox } from '@/api/inbox'
import { cn } from '@/components/ui/cn'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'

/** How often the bell asks the inbox itself, while the live poll does not carry the count */
const CHECK_EVERY_MS = 2 * 60_000
let lastCheck = 0

/**
 * Asks the inbox for its unread count, at most every two minutes across every
 * bell on the page. The live poll is meant to carry the count
 * (LiveSnapshot.unreadInbox); until the server fills it this keeps the dot
 * honest, and once it does the two agree.
 */
function checkUnread(): void {
  const now = Date.now()
  if (now - lastCheck < CHECK_EVERY_MS) return
  lastCheck = now
  getInbox().then(
    (page) => useAppStore.getState().setUnreadInbox(page.unread),
    (error: unknown) => {
      // The dot keeps its last count; the next bell after the interval asks again
      console.warn('[inbox] unread count check failed', error)
    },
  )
}

/**
 * The inbox bell for the screen headers (docs/WEB-APP-SPEC.md 3.4 and 5.4).
 * The unread count arrives with the live poll (LiveSnapshot.unreadInbox) and
 * from the bell's own check above; the inbox screen corrects it at once when
 * messages are read.
 */
export function InboxBell({ className }: { className?: string }) {
  const unread = useAppStore((s) => s.unreadInbox)
  useEffect(() => checkUnread(), [])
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
