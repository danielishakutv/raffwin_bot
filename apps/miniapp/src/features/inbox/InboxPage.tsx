import { motion } from 'framer-motion'
import {
  ArrowRightLeft,
  Bell,
  CalendarClock,
  ChevronRight,
  CircleX,
  Gift,
  Inbox,
  Megaphone,
  PartyPopper,
  RefreshCw,
  Sparkles,
  Ticket,
  Trophy,
  UserPlus,
  Wallet,
  type LucideIcon,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { InboxItem } from '@raffwin/shared/messaging'
import type { NotificationKind } from '@raffwin/shared/admin-types'
import { getInbox, markInboxRead } from '@/api/inbox'
import { errorMessage } from '@/api/errors'
import { popIn, staggerContainer } from '@/components/motion'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { cn } from '@/components/ui/cn'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageHeader } from '@/components/ui/PageHeader'
import { toast } from '@/components/ui/toastStore'
import { formatRelative } from '@/services/format'
import { haptics } from '@/services/haptics'
import { openExternal } from '@/services/platform'
import { sound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'

const KIND_ICON: Record<NotificationKind, { icon: LucideIcon; tone: string }> = {
  raffle_won: { icon: Trophy, tone: 'bg-sun/15 text-sun' },
  raffle_drawn: { icon: PartyPopper, tone: 'bg-magenta/20 text-magenta-2' },
  raffle_new: { icon: Ticket, tone: 'bg-grape/30 text-grape-2' },
  raffle_soon: { icon: CalendarClock, tone: 'bg-grape/30 text-grape-2' },
  raffle_cancelled: { icon: CircleX, tone: 'bg-coral/15 text-coral' },
  purchase: { icon: Wallet, tone: 'bg-mint/15 text-mint' },
  credit: { icon: Gift, tone: 'bg-mint/15 text-mint' },
  transfer: { icon: ArrowRightLeft, tone: 'bg-mint/15 text-mint' },
  referral: { icon: UserPlus, tone: 'bg-electric/20 text-electric-2' },
  comeback: { icon: Gift, tone: 'bg-sun/15 text-sun' },
  feature: { icon: Sparkles, tone: 'bg-electric/20 text-electric-2' },
  announcement: { icon: Megaphone, tone: 'bg-electric/20 text-electric-2' },
  reminder: { icon: Bell, tone: 'bg-white/8 text-mist' },
  system: { icon: Bell, tone: 'bg-white/8 text-mist' },
}

type Load = 'loading' | 'ready' | 'error'

/**
 * Where a message's link goes: an in-app path is opened in place; a full
 * address on this site likewise; anything else opens in a new tab. Null when
 * there is nothing to follow.
 */
function linkTarget(link: string | null): { inApp: string } | { external: string } | null {
  if (!link) return null
  if (link.startsWith('/') && !link.startsWith('//')) return { inApp: link }
  try {
    const url = new URL(link)
    if (url.origin === window.location.origin) return { inApp: `${url.pathname}${url.search}${url.hash}` }
    if (url.protocol === 'https:') return { external: url.toString() }
  } catch (error) {
    console.warn('[inbox] a message link is not an address; showing the message without it', link, error)
  }
  return null
}

/**
 * /inbox: every message Raffle Win sent this player inside the app (docs/
 * WEB-APP-SPEC.md 3.4 and 5.4), newest first, a page at a time. Tapping a
 * message marks it read and follows its link; "Mark all read" clears the bell.
 * Read marks are shown at once and sent in the background; a refused one is
 * put back and said.
 */
export function InboxPage() {
  const navigate = useNavigate()
  const setUnreadInbox = useAppStore((s) => s.setUnreadInbox)
  const unread = useAppStore((s) => s.unreadInbox)
  const [items, setItems] = useState<InboxItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [load, setLoad] = useState<Load>('loading')
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [markingAll, setMarkingAll] = useState(false)
  const loading = useRef(false)

  const fetchPage = useCallback(
    async (after?: string) => {
      if (loading.current) return
      loading.current = true
      setLoad('loading')
      setError(null)
      try {
        const page = await getInbox(after)
        setItems((cur) => (after ? [...cur, ...page.items.filter((i) => !cur.some((c) => c.id === i.id))] : page.items))
        setCursor(page.nextCursor)
        setUnreadInbox(page.unread)
        setLoad('ready')
      } catch (err) {
        console.warn('[inbox] could not load messages', err)
        setError(errorMessage(err, 'Could not load your messages. Check your connection and try again.'))
        setLoad('error')
      } finally {
        loading.current = false
      }
    },
    [setUnreadInbox],
  )

  useEffect(() => {
    void fetchPage()
  }, [fetchPage])

  const markRead = (ids: string[]) => {
    const fresh = ids.filter((id) => items.some((i) => i.id === id && !i.readAt))
    if (fresh.length === 0) return
    const stamp = new Date().toISOString()
    setItems((cur) => cur.map((i) => (fresh.includes(i.id) ? { ...i, readAt: stamp } : i)))
    setUnreadInbox(unread - fresh.length)
    markInboxRead(fresh).then(
      (r) => setUnreadInbox(r.unread),
      (err: unknown) => {
        console.warn('[inbox] could not mark a message read', err)
        setItems((cur) => cur.map((i) => (fresh.includes(i.id) ? { ...i, readAt: null } : i)))
        setUnreadInbox(unread)
        toast.error(errorMessage(err, 'Could not mark that message read. Try again.'))
      },
    )
  }

  const markAll = async () => {
    setMarkingAll(true)
    try {
      const r = await markInboxRead()
      const stamp = new Date().toISOString()
      setItems((cur) => cur.map((i) => (i.readAt ? i : { ...i, readAt: stamp })))
      setUnreadInbox(r.unread)
      haptics.notify('success')
    } catch (err) {
      console.warn('[inbox] could not mark everything read', err)
      toast.error(errorMessage(err, 'Could not mark your messages read. Try again.'))
    } finally {
      setMarkingAll(false)
    }
  }

  const tap = (item: InboxItem) => {
    sound.play('click')
    haptics.select()
    markRead([item.id])
    const target = linkTarget(item.link)
    if (!target) {
      // No link: the tap opens the whole message
      setOpen((cur) => (cur === item.id ? null : item.id))
    } else if ('inApp' in target) {
      navigate(target.inApp)
    } else {
      openExternal(target.external)
    }
  }

  const anyUnread = items.some((i) => !i.readAt) || unread > 0

  return (
    <div className="flex flex-col gap-3">
      <PageHeader
        title="Inbox"
        subtitle={unread > 0 ? `${unread} unread` : 'Draw results, prizes, payments and news'}
        back="/home"
        right={
          anyUnread ? (
            <BouncyButton size="sm" variant="secondary" sfx="click" loading={markingAll} onClick={() => void markAll()}>
              Mark all read
            </BouncyButton>
          ) : undefined
        }
      />

      {load === 'loading' && items.length === 0 ? (
        <ul className="flex flex-col gap-2" role="status" aria-label="Loading messages">
          {[0, 1, 2, 3].map((i) => (
            <li key={i} className="h-[76px] animate-pulse rounded-2xl bg-white/5" />
          ))}
        </ul>
      ) : load === 'error' && items.length === 0 ? (
        <div className="surface flex flex-col items-start gap-3 rounded-card p-4">
          <p className="text-[14px] text-coral">{error}</p>
          <BouncyButton variant="secondary" icon={<RefreshCw size={16} />} onClick={() => void fetchPage()}>
            Try again
          </BouncyButton>
        </div>
      ) : items.length === 0 ? (
        <EmptyState icon={<Inbox size={26} />} title="No messages yet" body="When a raffle you entered is drawn, you win, or Raffs reach your wallet, the message lands here." />
      ) : (
        <motion.ul variants={staggerContainer} initial="hidden" animate="show" className="flex flex-col gap-2">
          {items.map((item) => {
            const meta = KIND_ICON[item.kind] ?? KIND_ICON.system
            const Icon = meta.icon
            const isUnread = !item.readAt
            const expanded = open === item.id
            const hasLink = !!linkTarget(item.link)
            return (
              <motion.li key={item.id} variants={popIn}>
                <button
                  type="button"
                  onClick={() => tap(item)}
                  aria-expanded={hasLink ? undefined : expanded}
                  className={cn(
                    'tap flex w-full items-start gap-3 rounded-2xl p-3 text-left transition-colors',
                    isUnread ? 'surface border-grape-2/40' : 'bg-white/[0.03]',
                  )}
                >
                  <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-xl', meta.tone)}>
                    <Icon size={18} aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      {isUnread && <span className="h-2 w-2 shrink-0 rounded-full bg-magenta" aria-hidden />}
                      <span className={cn('min-w-0 flex-1 truncate text-[14.5px]', isUnread ? 'font-extrabold' : 'font-semibold text-mist')}>
                        {isUnread && <span className="sr-only">Unread: </span>}
                        {item.title}
                      </span>
                      <span className="nums shrink-0 text-[11.5px] text-haze">{formatRelative(item.createdAt)}</span>
                    </span>
                    <span className={cn('mt-0.5 block whitespace-pre-line text-[13px] leading-5 text-mist', !expanded && 'line-clamp-3')}>{item.body}</span>
                  </span>
                  {hasLink && <ChevronRight size={18} className="mt-2.5 shrink-0 text-haze" aria-hidden />}
                </button>
              </motion.li>
            )
          })}
        </motion.ul>
      )}

      {load === 'error' && items.length > 0 && <p className="px-1 text-[13px] text-coral">{error}</p>}
      {cursor && items.length > 0 && (
        <BouncyButton variant="secondary" loading={load === 'loading'} onClick={() => void fetchPage(cursor)}>
          Load older messages
        </BouncyButton>
      )}
    </div>
  )
}
