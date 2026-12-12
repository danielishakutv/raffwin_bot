/**
 * The Raffle Win WhatsApp channel (owner, 11 Dec): guides and important
 * updates. Players find it from:
 *   - Home header: a WhatsApp button, always there, opening what the channel offers
 *   - Home: a small card each time the app opens (closing or following hides it until next time)
 *   - Profile: a Community card near the top
 *   - "No draws today": a link for news of the next raffle
 *   - the bot: /community, and a button under /start and /help
 * All behind the whatsapp_channel feature switch.
 */
import { AnimatePresence, motion } from 'framer-motion'
import { BellRing, BookOpen, Megaphone, Trophy, X } from 'lucide-react'
import { useState } from 'react'
import { WHATSAPP_CHANNEL_URL } from '@raffwin/shared'
import { popIn } from '@/components/motion'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Sheet } from '@/components/ui/Sheet'
import { cn } from '@/components/ui/cn'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'
import { openExternal } from '@/services/telegram'
import { useAppStore } from '@/store/useAppStore'
import { track } from '@/services/track'

/** Closed (or followed) during this launch of the app; a fresh launch shows the card again */
let closedThisLaunch = false

/** `source` says which button, for the admin Analytics tab */
function openChannel(source: 'banner' | 'header' | 'profile' | 'no_draws') {
  haptics.select()
  track({ kind: 'whatsapp_click', source })
  openExternal(WHATSAPP_CHANNEL_URL)
}

const WHATSAPP_GREEN = 'text-[#25D366]'

/** What the channel gives players, in the order they care */
const PERKS = [
  { icon: BookOpen, text: 'Guides: how to enter, top up and collect a prize' },
  { icon: Megaphone, text: 'New raffles and draw times' },
  { icon: Trophy, text: 'Winners and prize deliveries' },
  { icon: BellRing, text: 'Important notices and changes' },
]

function Perks({ compact = false }: { compact?: boolean }) {
  return (
    <ul className={cn('flex flex-col', compact ? 'gap-1.5' : 'gap-2.5')}>
      {PERKS.map((p) => (
        <li key={p.text} className={cn('flex items-start gap-2.5 leading-5', compact ? 'text-[12.5px] text-mist' : 'text-[14px] text-cloud')}>
          <p.icon size={compact ? 14 : 17} className={cn('mt-0.5 shrink-0', WHATSAPP_GREEN)} />
          {p.text}
        </li>
      ))}
    </ul>
  )
}

function JoinButton({ source, block = true, onJoined }: { source: 'header' | 'profile'; block?: boolean; onJoined?: () => void }) {
  return (
    <BouncyButton
      variant="mint"
      block={block}
      icon={<WhatsAppMark size={18} />}
      onClick={() => {
        openChannel(source)
        onJoined?.()
      }}
    >
      Join on WhatsApp
    </BouncyButton>
  )
}

/** Everything about the channel, with the join button */
export function CommunitySheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title="Raffle Win community">
      <div className="flex flex-col gap-5 pb-4 pt-1">
        <div className="flex items-center gap-3">
          <span className={cn('flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[#25D366]/15', WHATSAPP_GREEN)}>
            <WhatsAppMark size={28} />
          </span>
          <p className="text-[14px] leading-5 text-mist">Our WhatsApp channel is where we post guides and everything you should not miss.</p>
        </div>
        <Perks />
        <JoinButton source="header" onJoined={onClose} />
        <p className="text-center text-[12px] text-haze">Free to follow. Other followers cannot see your phone number.</p>
      </div>
    </Sheet>
  )
}

/** Home header: always there, so the channel is never hard to find */
export function CommunityHeaderButton() {
  const on = useAppStore((s) => s.features.whatsapp_channel)
  const [open, setOpen] = useState(false)
  if (!on) return null
  return (
    <>
      <button
        type="button"
        aria-label="Raffle Win community on WhatsApp"
        onClick={() => {
          sound.play('click')
          haptics.select()
          setOpen(true)
        }}
        className={cn('tap relative flex items-center justify-center rounded-full glass', WHATSAPP_GREEN)}
      >
        <WhatsAppMark size={20} />
      </button>
      <CommunitySheet open={open} onClose={() => setOpen(false)} />
    </>
  )
}

/** "No draws today": where news of the next raffle comes first */
export function ChannelNudge({ className }: { className?: string }) {
  const on = useAppStore((s) => s.features.whatsapp_channel)
  if (!on) return null
  return (
    <button
      type="button"
      onClick={() => {
        sound.play('click')
        openChannel('no_draws')
      }}
      className={cn('tap inline-flex items-center gap-1.5 text-[13px] font-bold', WHATSAPP_GREEN, className)}
    >
      <WhatsAppMark size={16} /> Get raffle news on WhatsApp
    </button>
  )
}

/** The WhatsApp speech-bubble mark, so players know where the button goes */
function WhatsAppMark({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" className={className} fill="currentColor">
      <path d="M12.04 2C6.58 2 2.15 6.42 2.15 11.88c0 1.75.46 3.45 1.33 4.95L2 22l5.3-1.39a9.9 9.9 0 0 0 4.74 1.21h.01c5.46 0 9.89-4.43 9.89-9.89A9.83 9.83 0 0 0 12.04 2Zm0 18.15h-.01a8.2 8.2 0 0 1-4.19-1.15l-.3-.18-3.14.82.84-3.06-.2-.31a8.2 8.2 0 0 1-1.26-4.39c0-4.54 3.7-8.23 8.26-8.23a8.23 8.23 0 0 1 8.23 8.24c0 4.54-3.7 8.26-8.23 8.26Zm4.52-6.16c-.25-.12-1.47-.72-1.69-.81-.23-.08-.39-.12-.56.13-.16.24-.64.8-.78.97-.15.16-.29.18-.54.06-.25-.13-1.05-.39-1.99-1.23a7.46 7.46 0 0 1-1.38-1.72c-.14-.25 0-.38.11-.5.11-.11.25-.29.37-.43.13-.15.17-.25.25-.42.08-.16.04-.31-.02-.43-.06-.13-.56-1.35-.77-1.84-.2-.48-.41-.42-.56-.43h-.48a.92.92 0 0 0-.66.31c-.23.25-.87.85-.87 2.07s.89 2.4 1.01 2.56c.12.17 1.75 2.67 4.24 3.74.59.26 1.05.41 1.41.52.6.19 1.14.16 1.56.1.48-.07 1.47-.6 1.68-1.18.21-.58.21-1.08.14-1.18-.06-.1-.22-.16-.47-.29Z" />
    </svg>
  )
}

/** Home: a quiet invitation to follow the channel, once per app launch */
export function ChannelBanner() {
  const on = useAppStore((s) => s.features.whatsapp_channel)
  const [shown, setShown] = useState(!closedThisLaunch)
  const close = () => {
    closedThisLaunch = true
    setShown(false)
  }
  return (
    <AnimatePresence initial={false}>
      {on && shown && (
        <motion.section
          key="whatsapp-channel"
          variants={popIn}
          exit="exit"
          className="surface relative flex items-center gap-3 rounded-card p-3.5 pr-10"
          aria-label="Raffle Win on WhatsApp"
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#25D366]/15 text-[#25D366]">
            <WhatsAppMark size={22} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[14px] font-bold leading-5">Community updates on WhatsApp</p>
            <p className="text-[12.5px] leading-5 text-mist">Guides, new raffles, winners and important notices, on WhatsApp too.</p>
          </div>
          <BouncyButton
            variant="mint"
            size="sm"
            className="shrink-0"
            onClick={() => {
              openChannel('banner')
              close()
            }}
          >
            Follow
          </BouncyButton>
          <button
            type="button"
            aria-label="Not now"
            onClick={() => {
              sound.play('click')
              close()
            }}
            className="absolute right-1.5 top-1.5 flex h-8 w-8 items-center justify-center rounded-full text-haze hover:text-cloud"
          >
            <X size={16} />
          </button>
        </motion.section>
      )}
    </AnimatePresence>
  )
}

/** Profile: the community card near the top, with what the channel offers and the join button */
export function ChannelCard({ className }: { className?: string }) {
  const on = useAppStore((s) => s.features.whatsapp_channel)
  if (!on) return null
  return (
    <motion.section variants={popIn} className={cn('surface flex flex-col gap-3 rounded-card border border-[#25D366]/30 p-4', className)}>
      <div className="flex items-center gap-3">
        <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#25D366]/15', WHATSAPP_GREEN)}>
          <WhatsAppMark size={22} />
        </span>
        <div className="min-w-0">
          <h2 className="text-[15px] font-bold">Raffle Win community</h2>
          <p className="text-[13px] text-mist">Guides and updates on our WhatsApp channel</p>
        </div>
      </div>
      <Perks compact />
      <JoinButton source="profile" />
    </motion.section>
  )
}
