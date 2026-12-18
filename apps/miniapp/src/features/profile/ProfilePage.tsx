import { motion } from 'framer-motion'
import { Bell, ChevronRight, History, Inbox, KeyRound, LogOut, MapPin, Settings2, ShieldCheck, Ticket, Trophy, UserPlus, UserRound } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { staggerContainer, popIn } from '@/components/motion'
import { InstallCard } from '@/components/pwa/InstallCard'
import { Avatar } from '@/components/ui/Avatar'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { cn } from '@/components/ui/cn'
import { Toggle } from '@/components/ui/Field'
import { toast } from '@/components/ui/toastStore'
import { ChannelCard } from '@/features/community/WhatsAppChannel'
import { sound } from '@/services/sound'
import { useAppStore, useMyWins } from '@/store/useAppStore'
import { usePhoneRequirementMet } from './contactRule'
import { SectionCard } from './SectionCard'
import { MessagesSection, PersonalInfoSection } from './sections'

/**
 * Profile hub: who I am, prize delivery, sign-in and security, messages,
 * my history, sound, installing the app, and signing out. There is no admin
 * card: the admin lives on its own address (docs/WEB-APP-SPEC.md 1.6).
 */
export function ProfilePage() {
  const navigate = useNavigate()
  const profile = useAppStore((s) => s.profile)
  const entries = useAppStore((s) => s.entries)
  const transactions = useAppStore((s) => s.transactions)
  const unread = useAppStore((s) => s.unreadInbox)
  const wins = useMyWins()
  const settings = useAppStore((s) => s.settings)
  const setMuted = useAppStore((s) => s.setMuted)
  const setMusic = useAppStore((s) => s.setMusic)
  const signOut = useAppStore((s) => s.signOut)
  const reachable = usePhoneRequirementMet()
  const [open, setOpen] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)

  // Signing out clears the profile: leave the app area.
  useEffect(() => {
    if (!profile) navigate('/', { replace: true })
  }, [profile, navigate])

  if (!profile) return null
  const toggle = (id: string) => setOpen((cur) => (cur === id ? null : id))

  const links = [
    { to: '/inbox', icon: Inbox, label: 'Inbox', count: unread > 0 ? `${unread} new` : null },
    { to: '/profile/history', icon: History, label: 'Transaction history', count: transactions.length },
    { to: '/profile/entries', icon: Ticket, label: 'My entries', count: entries.reduce((s, e) => s + e.qty, 0) },
    { to: '/profile/wins', icon: Trophy, label: 'My wins', count: wins.length },
    { to: '/referrals', icon: UserPlus, label: 'Invite friends, earn 10%', count: null },
  ]

  const signInSummary = [profile.phoneVerified ? 'Phone' : null, profile.emailVerified ? 'Email' : null].filter(Boolean).join(' and ')

  const leave = async () => {
    setSigningOut(true)
    // signOut never rejects: whatever the server says, this device is signed out
    await signOut()
    toast.info('You are signed out.')
  }

  return (
    <motion.div variants={staggerContainer} initial="hidden" animate="show" className="flex flex-col gap-4">
      <motion.header variants={popIn} className="surface flex items-center gap-4 rounded-card p-4">
        <Avatar name={profile.fullName} seed={profile.username} image={profile.verification.selfieImage} size={64} />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[20px] font-bold">{profile.fullName}</h1>
          <p className="truncate text-[13px] text-mist">@{profile.username}</p>
          <p className={cn('mt-1.5 inline-flex items-center gap-1 text-[12px] font-bold', profile.kycComplete ? 'text-mint' : 'text-sun')}>
            <ShieldCheck size={14} /> {profile.kycComplete ? 'Ready to receive prizes' : 'Delivery details needed for prizes'}
          </p>
        </div>
      </motion.header>

      {/* Guides and updates: near the top so players find it */}
      <ChannelCard />

      <motion.div variants={popIn} className="flex flex-col gap-3">
        <SectionCard id="personal" icon={<UserRound size={20} />} title="Personal info" summary={`${profile.fullName} · @${profile.username}`} open={open === 'personal'} onToggle={toggle}>
          <PersonalInfoSection key={profile.username + profile.fullName} profile={profile} />
        </SectionCard>
        <RowLink
          to="/profile/security"
          icon={<KeyRound size={20} />}
          title="Sign-in and security"
          summary={signInSummary ? `${signInSummary} confirmed · password · signed-in devices` : 'Phone, email, password and signed-in devices'}
          attention={!reachable ? 'Add your phone number' : null}
        />
        <RowLink
          to="/kyc"
          icon={<MapPin size={20} />}
          title="Prize delivery (KYC)"
          summary={profile.delivery ? `${profile.delivery.motorPark}, ${profile.delivery.city}` : 'Your name, phone and nearest motor park'}
        />
        <SectionCard id="messages" icon={<Bell size={20} />} title="Messages" summary="Email news, WhatsApp updates and reminders" open={open === 'messages'} onToggle={toggle}>
          <MessagesSection profile={profile} />
        </SectionCard>
      </motion.div>

      <motion.nav variants={popIn} aria-label="My activity" className="surface flex flex-col divide-y divide-white/8 rounded-card">
        {links.map((l) => (
          <Link key={l.to} to={l.to} onClick={() => sound.play('click')} className="tap flex items-center gap-3 p-4">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/8 text-mist">
              <l.icon size={20} />
            </span>
            <span className="flex-1 text-[15px] font-bold">{l.label}</span>
            <span className={cn('nums text-[13px] font-bold', typeof l.count === 'string' ? 'text-magenta-2' : 'text-mist')}>{l.count}</span>
            <ChevronRight size={18} className="text-haze" />
          </Link>
        ))}
      </motion.nav>

      <motion.section variants={popIn} className="surface rounded-card p-4">
        <h2 className="flex items-center gap-2 text-[15px] font-bold">
          <Settings2 size={18} className="text-mist" /> Sound
        </h2>
        <div className="mt-2 flex flex-col divide-y divide-white/8">
          <Toggle checked={!settings.muted} onChange={(on) => setMuted(!on)} label="Sound effects" description="Taps, entries, wins" />
          <Toggle checked={settings.music} onChange={setMusic} label="Background tune" description="Soft loop at low volume" disabled={settings.muted} />
        </div>
      </motion.section>

      {/* Hides itself once installed, or where the browser cannot install */}
      <motion.div variants={popIn}>
        <InstallCard />
      </motion.div>

      <motion.div variants={popIn} className="flex flex-col gap-2 pb-2">
        <BouncyButton variant="outline" block sfx="click" loading={signingOut} icon={<LogOut size={18} />} onClick={() => void leave()}>
          Sign out
        </BouncyButton>
        <p className="text-center text-[12px] text-haze">Signs out this device only. To sign out everywhere, use Sign-in and security.</p>
      </motion.div>
    </motion.div>
  )
}

function RowLink({ to, icon, title, summary, attention }: { to: string; icon: React.ReactNode; title: string; summary: string; attention?: string | null }) {
  return (
    <Link to={to} onClick={() => sound.play('click')} className="tap surface flex items-center gap-3 rounded-card p-4">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/8 text-mist">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-bold">{title}</span>
        {attention ? (
          <span className="block truncate text-[13px] font-semibold text-sun">{attention}</span>
        ) : (
          <span className="block truncate text-[13px] text-mist">{summary}</span>
        )}
      </span>
      <ChevronRight size={18} className="text-haze" />
    </Link>
  )
}
