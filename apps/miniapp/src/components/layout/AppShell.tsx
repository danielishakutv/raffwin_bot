import { AnimatePresence, motion } from 'framer-motion'
import { Suspense, useEffect } from 'react'
import { useLocation, useOutlet } from 'react-router-dom'
import { TabBar } from './TabBar'
import { cn } from '@/components/ui/cn'
import { pageVariants } from '@/components/motion'
import { LiveDrawShow } from '@/features/raffles/LiveDrawShow'
import { WelcomeBack } from '@/features/welcome/WelcomeBack'
import { Spinner } from '@/components/ui/Spinner'
import { trackScreen } from '@/services/track'

const TAB_ROOTS = ['/home', '/raffles', '/wallet', '/profile']

/** While a screen's code downloads (each screen is its own file, docs/WEB-APP-SPEC.md 8.5.2) */
const screenLoading = (
  <div role="status" aria-label="Loading" className="flex min-h-[50dvh] items-center justify-center">
    <Spinner className="h-7 w-7 text-grape-2" />
  </div>
)

/**
 * Phone-width column with the tab bar; pages fade/slide between tabs. Loaded
 * on demand with the signed-in screens (it brings framer-motion, the live draw
 * show and the sounds), never for the landing or sign-in screens.
 * Connection problems show in the app-wide OfflineBanner.
 */
export function AppShell() {
  const { pathname } = useLocation()
  const outlet = useOutlet()
  const root = `/${pathname.split('/')[1] ?? ''}`
  const showTabs = TAB_ROOTS.includes(root)

  // Every screen starts at the top, wherever the last one was scrolled to
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    trackScreen(pathname)
  }, [pathname])

  return (
    <div className="relative mx-auto min-h-dvh w-full max-w-[520px] overflow-x-clip md:border-x md:border-white/5">
      <main className={cn('safe-top px-4 pt-4', showTabs ? 'pb-tabbar' : 'pb-8')}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={root} variants={pageVariants} initial="initial" animate="animate" exit="exit">
            <Suspense fallback={screenLoading}>{outlet}</Suspense>
          </motion.div>
        </AnimatePresence>
      </main>
      {showTabs && <TabBar />}
      {/* "Welcome back! 1 free Raff added", once, after a come-back offer is claimed */}
      <WelcomeBack />
      {/* A raffle drawn while the app is open (or recently) plays its live draw over any screen */}
      <LiveDrawShow />
    </div>
  )
}
