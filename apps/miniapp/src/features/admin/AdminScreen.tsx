/**
 * The admin screen. Plain black and white on purpose. Always a normal browser
 * page (spec 5.5): signed out it shows the sign-in (WebSignIn), signed in the
 * tabs below. Every request it makes is written to the audit log by the API.
 *
 * Phones get a sticky header with a sideways-scrolling tab strip; wide
 * screens get a sidebar. Tabs live in ./tabs and ./raffles. Each tab needs
 * the permission the API checks for it, so an edited role shows exactly
 * what it may use.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  BarChart3,
  BookOpen,
  ClipboardCheck,
  CreditCard,
  LineChart,
  Cog,
  Gift,
  Lock,
  Megaphone,
  ScrollText,
  ShieldAlert,
  ShieldCheck,
  TicketCheck,
  ToggleRight,
  UserCog,
  Users,
  Wallet,
} from 'lucide-react'
import { cn } from '@/components/ui/cn'
import { env } from '@/services/env'
import { ProtectGate } from './account/ProtectGate'
import { adminCall, useAdminSession } from './adminSession'
import { envLabel } from './envLabel'
import { RafflesTab } from './raffles/RafflesTab'
import { AdminsTab } from './tabs/AdminsTab'
import { AnalyticsTab } from './tabs/AnalyticsTab'
import { ApprovalsTab } from './tabs/ApprovalsTab'
import { BooksTab } from './tabs/BooksTab'
import { FeaturesTab } from './tabs/FeaturesTab'
import { FinanceTab } from './tabs/FinanceTab'
import { AuditTab, SecurityTab } from './tabs/LogTabs'
import { MessagesTab } from './tabs/MessagesTab'
import { OverviewTab } from './tabs/OverviewTab'
import { PaymentsTab } from './tabs/PaymentsTab'
import { PlayersTab } from './tabs/PlayersTab'
import { SettingsTab } from './tabs/SettingsTab'
import { VouchersTab } from './tabs/VouchersTab'
import { AskDialog, Button } from './ui'
import { WebSignIn } from './WebSignIn'

type Tab =
  | 'overview'
  | 'analytics'
  | 'raffles'
  | 'finance'
  | 'payments'
  | 'books'
  | 'vouchers'
  | 'approvals'
  | 'players'
  | 'messages'
  | 'features'
  | 'settings'
  | 'security'
  | 'audit'
  | 'admins'
const TABS: { id: Tab; label: string; icon: ReactNode; perm?: string }[] = [
  { id: 'overview', label: 'Overview', icon: <BarChart3 size={16} />, perm: 'overview.read' },
  { id: 'analytics', label: 'Analytics', icon: <LineChart size={16} />, perm: 'analytics.read' },
  { id: 'raffles', label: 'Raffles', icon: <Gift size={16} />, perm: 'raffles.read' },
  { id: 'finance', label: 'Finance', icon: <Wallet size={16} />, perm: 'finance.read' },
  { id: 'payments', label: 'Payments', icon: <CreditCard size={16} />, perm: 'payments.read' },
  { id: 'books', label: 'Books', icon: <BookOpen size={16} />, perm: 'books.read' },
  { id: 'vouchers', label: 'Vouchers', icon: <TicketCheck size={16} />, perm: 'vouchers.read' },
  { id: 'approvals', label: 'Approvals', icon: <ClipboardCheck size={16} />, perm: 'approvals.read' },
  { id: 'players', label: 'Players', icon: <Users size={16} />, perm: 'users.read' },
  { id: 'messages', label: 'Messages', icon: <Megaphone size={16} />, perm: 'messages.read' },
  { id: 'features', label: 'Features', icon: <ToggleRight size={16} />, perm: 'features.read' },
  // Always there: My account lives in it
  { id: 'settings', label: 'Settings', icon: <Cog size={16} /> },
  { id: 'security', label: 'Security', icon: <ShieldAlert size={16} />, perm: 'security.read' },
  { id: 'audit', label: 'Audit', icon: <ScrollText size={16} />, perm: 'audit.read' },
  { id: 'admins', label: 'Admins', icon: <UserCog size={16} />, perm: 'admins.manage' },
]

const TAB_KEY = 'raffwin_admin_tab'
function rememberedTab(): Tab {
  try {
    const t = sessionStorage.getItem(TAB_KEY)
    return TABS.some((x) => x.id === t) ? (t as Tab) : 'overview'
  } catch (e) {
    // Storage blocked in this browser: start on the overview
    console.warn('[admin] could not read the remembered tab', e)
    return 'overview'
  }
}

export function AdminScreen() {
  const { token, me, error, expiresAt, idleMinutes, kept } = useAdminSession()
  const [tab, setTabState] = useState<Tab>(rememberedTab)
  const scroller = useRef<HTMLDivElement>(null)
  const scrollTop = useCallback(() => scroller.current?.scrollTo({ top: 0, behavior: 'smooth' }), [])
  const setTab = (t: Tab) => {
    setTabState(t)
    try {
      sessionStorage.setItem(TAB_KEY, t)
    } catch (e) {
      console.warn('[admin] could not remember the tab', e)
    }
    scroller.current?.scrollTo({ top: 0 })
  }
  // Keep the chosen tab in view in the phone strip
  const strip = useRef<HTMLDivElement>(null)
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' })
  }, [tab])

  if (!token || !me) return <WebSignIn reason={error} />

  // An authenticator is required now: only My account (and Lock) answer until it is set up
  const mustEnrol = me.protect.mustEnrol && !me.totpEnrolled
  const tabs = mustEnrol ? TABS.filter((t) => t.id === 'settings') : TABS.filter((t) => !t.perm || me.permissions.includes(t.perm))
  const fallback = tabs.some((t) => t.id === 'overview') ? 'overview' : tabs[0].id
  const active = tabs.some((t) => t.id === tab) ? tab : fallback
  const superAdmin = me.role === 'super_admin'
  const until = expiresAt ? new Date(expiresAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' }) : '-'
  const idle = idleMinutes ? (idleMinutes >= 60 ? `${idleMinutes / 60} h` : `${idleMinutes} min`) : null

  const lock = () => {
    void adminCall('POST', '/auth/logout')
      .catch((err: unknown) => console.warn('[admin] logout request failed; locking here anyway', err))
      .finally(() => useAdminSession.getState().clear())
  }

  return (
    <div ref={scroller} className="fixed inset-0 z-40 overflow-y-auto overflow-x-hidden bg-neutral-50 font-body text-black antialiased">
      <AskDialog />
      <ProtectGate onLock={lock} />
      <header className="sticky top-0 z-20 border-b border-black/15 bg-white/95 backdrop-blur">
        <p
          className={cn(
            'px-4 py-1 text-center text-[11.5px] font-bold tracking-wide',
            env.isProduction ? 'bg-black text-white' : 'bg-[repeating-linear-gradient(135deg,#fff_0_8px,#f1f1f1_8px_16px)] text-black',
          )}
        >
          {envLabel()} · {env.isProduction ? 'real players and raffles' : 'sample data, nothing here reaches the live app'}
        </p>
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-x-2 text-[15px] font-extrabold leading-tight">
              Raffle Win admin
              <span className="rounded-full border border-black/20 px-2 py-px text-[11px] font-semibold text-neutral-700">
                {me.name} · {me.roleName || me.role.replace(/_/g, ' ')}
              </span>
              {me.trustedDevice && (
                <span className="inline-flex items-center gap-1 rounded-full border border-black/20 px-2 py-px text-[11px] font-semibold text-neutral-700">
                  <ShieldCheck size={11} /> Trusted browser
                </span>
              )}
              {me.atRisk && (
                <span className="inline-flex items-center gap-1 rounded-full bg-black px-2 py-px text-[11px] font-bold text-white">
                  <ShieldAlert size={11} /> Marked at risk: full checks on every sign-in
                </span>
              )}
            </p>
            <p className="mt-0.5 text-[11.5px] leading-snug text-neutral-500">
              Signed in until {until}
              {idle ? `, locks after ${idle} unused` : ''}. {kept ?? ''}
            </p>
          </div>
          <Button size="sm" icon={<Lock size={14} />} onClick={lock}>
            Lock
          </Button>
        </div>
        {/* Phone and tablet: a sideways tab strip */}
        <nav ref={strip} className="overflow-x-auto px-3 pb-2 [scrollbar-width:none] lg:hidden [&::-webkit-scrollbar]:hidden" aria-label="Admin sections">
          <div className="flex w-max gap-1">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-current={active === t.id ? 'page' : undefined}
                onClick={() => setTab(t.id)}
                className={cn(
                  'inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-[13px] font-semibold transition-colors duration-200',
                  active === t.id ? 'bg-black text-white' : 'text-neutral-600 hover:bg-neutral-100 hover:text-black',
                )}
              >
                {t.icon}
                {t.label}
              </button>
            ))}
          </div>
        </nav>
      </header>

      <div className="mx-auto flex max-w-[1400px] gap-6 px-4 lg:px-6">
        {/* Wide screens: sidebar */}
        <nav className="sticky top-[92px] hidden h-max w-52 shrink-0 py-6 lg:block" aria-label="Admin sections">
          <ul className="grid gap-0.5">
            {tabs.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  aria-current={active === t.id ? 'page' : undefined}
                  onClick={() => setTab(t.id)}
                  className={cn(
                    'flex h-10 w-full items-center gap-2.5 rounded-lg px-3 text-left text-[13.5px] font-semibold transition-colors duration-200',
                    active === t.id ? 'bg-black text-white' : 'text-neutral-600 hover:bg-white hover:text-black',
                  )}
                >
                  {t.icon}
                  {t.label}
                </button>
              </li>
            ))}
          </ul>
        </nav>

        <main key={active} className="admin-in min-w-0 flex-1 py-4 pb-20 text-[14px] lg:py-6">
          {active === 'overview' && <OverviewTab can={me.permissions} />}
          {active === 'analytics' && <AnalyticsTab />}
          {active === 'raffles' && <RafflesTab can={me.permissions} superAdmin={superAdmin} onScrollTop={scrollTop} />}
          {active === 'finance' && <FinanceTab can={me.permissions} />}
          {active === 'payments' && <PaymentsTab can={me.permissions} superAdmin={superAdmin} />}
          {active === 'books' && <BooksTab can={me.permissions} />}
          {active === 'vouchers' && <VouchersTab can={me.permissions} superAdmin={superAdmin} />}
          {active === 'approvals' && <ApprovalsTab can={me.permissions} />}
          {active === 'players' && <PlayersTab can={me.permissions} superAdmin={superAdmin} />}
          {active === 'messages' && <MessagesTab can={me.permissions} />}
          {active === 'features' && <FeaturesTab can={me.permissions} />}
          {active === 'settings' && <SettingsTab me={me} mustEnrol={mustEnrol} />}
          {active === 'security' && <SecurityTab />}
          {active === 'audit' && <AuditTab />}
          {active === 'admins' && <AdminsTab me={me} />}
        </main>
      </div>
    </div>
  )
}
