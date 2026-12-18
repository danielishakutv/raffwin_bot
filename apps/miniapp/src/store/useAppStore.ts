/**
 * Client state. Data comes from the API layer (src/api) and is cached here;
 * only user settings are persisted by the store itself.
 *
 * Signing in (docs/WEB-APP-SPEC.md 5.1): `auth` is 'unknown' until boot has
 * decided, then 'signed_in' or 'signed_out'. A visitor who never signed in
 * (no raffwin.signed_in flag) is signed out at once, with no request. A
 * refused refresh signs the player out (api/session.ts onSessionEnded); a
 * network problem does not: boot keeps the session, shows the error and tries
 * again with back-off.
 */
import { useMemo } from 'react'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { defaultFeatures, FEATURE_KEYS, type FeatureMap } from '@raffwin/shared'
import * as api from '@/api'
import { ApiError } from '@/api/errors'
import { isSignedOutError, onSessionEnded, refreshWorthTrying } from '@/api/session'
import type { EnterRaffleResponse, RedeemVoucherResponse, SendRaffsRequest } from '@/api/types'
import type {
  Bootstrap,
  LiveSnapshot,
  ContactPrefs,
  Entry,
  Profile,
  Raffle,
  KycInput,
  StreakState,
  Transaction,
  TransferResult,
  WinnerSlot,
} from '@/data/types'
import { prepareLaunchUrl, takeTelegramInitData, telegramNameOf } from '@/services/launch'
import { isRateValid, type RateQuote } from '@/services/rates'
import { sound } from '@/services/sound'
import { useToast } from '@/components/ui/toastStore'

export type RateStatus = 'idle' | 'loading' | 'ready' | 'expired' | 'error'

/** unknown: boot has not decided yet (the splash shows); then signed in or signed out */
export type AuthStatus = 'unknown' | 'signed_in' | 'signed_out'
/** Why the player is signed out: they pressed Sign out, or the server ended the session */
export type SignOutReason = 'user' | 'expired'

/** "Continue as <name>?" for a page opened inside Telegram (see AppState.telegramOffer) */
export interface TelegramOffer {
  /** From Telegram's signed launch data: "@ada" or "Ada Obi"; null when it carries none */
  name: string | null
  /** The server's sentence when it refused (no account for this Telegram user, or the account has a password) */
  refused: string | null
}

export interface Settings {
  muted: boolean
  music: boolean
  swipeHintSeen: boolean
  /** The player hid their Raffs balance (eye button); remembered on this device */
  hideBalance?: boolean
}

export interface AppState {
  auth: AuthStatus
  /** Set when the player became signed out during this visit; null on a fresh signed-out open */
  signOutReason: SignOutReason | null
  /**
   * A sentence for the sign-in or sign-up screen from a refused Telegram
   * sign-in (an unknown Telegram user, or an account that already has a
   * password). The screen shows it once and clears it (clearAuthNotice).
   */
  authNotice: string | null
  /**
   * The page was opened inside Telegram and this browser has no session of
   * its own: the app asks "Continue as <name>?" before signing in with
   * Telegram (TelegramOffer). Never offered while a session exists, so a
   * crafted link cannot replace the player already signed in here.
   */
  telegramOffer: TelegramOffer | null
  /** True once the signed-in player's data (bootstrap) is loaded */
  booted: boolean
  booting: boolean
  /** Why boot could not finish (offline, server trouble); boot retries by itself */
  bootError: string | null
  /**
   * Boot keeps being refused in a way a retry will not fix (the account is
   * suspended, or the server refused the session request twice running):
   * the boot screens then also offer to sign out on this device.
   */
  bootCanSignOut: boolean
  /** Why live updates are paused (shown in the app), or null while they flow */
  liveError: string | null
  profile: Profile | null
  onboardingComplete: boolean
  balance: number
  raffles: Raffle[]
  entries: Entry[]
  transactions: Transaction[]
  rate: RateQuote | null
  rateStatus: RateStatus
  settings: Settings
  /** Effective feature switches for this player: from bootstrap, then every live poll */
  features: FeatureMap
  /** Raffs a come-back offer just credited, until the app has said so once */
  welcomeBack: { raffs: number } | null
  /** Daily streak (feature daily_streak); null until loaded */
  streak: StreakState | null
  /** Unread inbox messages, from every live poll (0 until the API reports it) */
  unreadInbox: number

  /** Decides signed in or out and loads the player's data. Safe to call again (does nothing while running). */
  boot: () => Promise<void>
  /** After a sign-in route opened a session (api/auth.ts adopted it): load the player's data */
  afterSignIn: () => Promise<void>
  /** The server ended the session (refresh refused): forget the player, go to sign-in */
  sessionEnded: () => void
  clearAuthNotice: () => void
  /** The player confirmed "Continue as <name>?": sign in with Telegram's launch data. Throws ApiError on a network or server problem. */
  acceptTelegramSignIn: () => Promise<void>
  /** "Not now": forget Telegram's launch data for this page load */
  declineTelegramSignIn: () => void
  /** The inbox screen read messages: the bell follows at once, without waiting for the next poll */
  setUnreadInbox: (unread: number) => void
  /** Merges a polled snapshot; fetches full data only for what it shows has changed */
  applyLive: (live: LiveSnapshot) => Promise<void>
  /** Full reload of everything (used when the app comes back to the foreground) */
  refreshAll: () => Promise<void>
  setLiveError: (message: string | null) => void
  /** The welcome-back message has been shown */
  consumeWelcomeBack: () => void
  saveKyc: (input: KycInput) => Promise<void>
  completeOnboarding: () => Promise<void>
  refreshRate: () => Promise<void>
  /** Called every second by the rate lifecycle hook. */
  tickRate: (now: number) => void
  refreshRaffles: () => Promise<void>
  /** idempotencyKey: one per confirmation, reused on retry, so a lost reply never makes a second entry */
  enterRaffle: (raffleId: string, qty: number, idempotencyKey: string, priceRaffs?: number) => Promise<EnterRaffleResponse>
  /** Wallet > Redeem a code */
  redeemVoucher: (code: string) => Promise<RedeemVoucherResponse>
  /** Name and username only; phone and email change through the code flow (api/account.ts) */
  updateProfile: (patch: Partial<Pick<Profile, 'fullName' | 'username'>>) => Promise<void>
  updateContactPrefs: (prefs: ContactPrefs) => Promise<void>
  /** Re-reads the profile (after a contact change, a first password, and so on) */
  refreshProfile: () => Promise<Profile>
  /** Puts a profile the API answered with into the store (e.g. api.verifyContactChange) */
  setProfile: (profile: Profile) => void
  setReminders: (on: boolean) => Promise<void>
  loadStreak: () => Promise<StreakState>
  claimStreak: () => Promise<{ raffs: number; state: StreakState }>
  /** idempotencyKey: one per confirmation, reused on retry, so a lost reply never sends twice */
  sendRaffs: (req: SendRaffsRequest) => Promise<TransferResult>
  /** Signs out on the server and here; the router then shows the landing page */
  signOut: () => Promise<void>
  setMuted: (muted: boolean) => void
  setMusic: (music: boolean) => void
  markSwipeHintSeen: () => void
  setHideBalance: (hidden: boolean) => void
}

let rateInFlight: Promise<void> | null = null
/** After a failed or stale rate fetch, wait until then before asking again (not every second) */
let rateRetryAt = 0
const RATE_RETRY_AFTER_ERROR_MS = 30_000
/** A phone clock ahead of the server can fetch the old hour's quote just before the server moves on */
const RATE_RETRY_WHEN_STALE_MS = 5_000
let streakInFlight: Promise<StreakState> | null = null

function sameFeatures(a: FeatureMap, b: FeatureMap): boolean {
  return FEATURE_KEYS.every((k) => a[k] === b[k])
}

/**
 * The store's part of a bootstrap. A come-back credit is kept until shown
 * (a later bootstrap without one must not erase it), and a bootstrap from an
 * API that predates feature switches leaves every feature at its default.
 */
function fromBootstrap(data: Bootstrap, current: AppState) {
  const { welcomeBack, features, ...rest } = data
  const nextFeatures = features ?? defaultFeatures()
  return {
    ...rest,
    features: sameFeatures(nextFeatures, current.features) ? current.features : nextFeatures,
    welcomeBack: welcomeBack ?? current.welcomeBack,
  }
}
/** Raffle content versions from the previous live poll (null until the first one) */
let liveVersions: Map<string, string> | null = null

/** Boot retries after a network or server problem: 2 s, 4 s, 8 s ... up to a minute */
const BOOT_RETRY_FIRST_MS = 2000
const BOOT_RETRY_MAX_MS = 60_000
let bootRetryTimer: number | undefined
let bootFailures = 0
/** Boot refusals in a row that a retry will not cure (403 FORBIDDEN from the session request) */
let bootRefusals = 0
const BOOT_REFUSALS_BEFORE_SIGN_OUT = 2
/** Telegram's initData from the address, held until the player has answered "Continue as <name>?" */
let telegramInitData: string | null | undefined
/** While the player's own sign-out runs, a refused refresh is not "the session ended" */
let signingOut = false

/**
 * Signed out from the first render when there is no session to try (no
 * signed-in flag), so the landing page paints at once instead of a splash.
 * Telegram's launch data alone does not make it 'unknown': it only leads to a
 * question, which boot raises once it has run. The address is read first: the
 * store can load before main.tsx runs.
 */
function initialAuth(): AuthStatus {
  prepareLaunchUrl()
  return refreshWorthTrying() ? 'unknown' : 'signed_out'
}

/** Takes Telegram's launch data from launch.ts once per page load */
function heldTelegramInitData(): string | null {
  if (telegramInitData === undefined) telegramInitData = takeTelegramInitData()
  return telegramInitData
}

/** The "Continue as <name>?" question for a signed-out browser opened inside Telegram, or null */
function telegramOfferNow(): AppState['telegramOffer'] {
  const data = heldTelegramInitData()
  return data ? { name: telegramNameOf(data), refused: null } : null
}

/** Everything a signed-out visitor must not see from the previous player */
function signedOutData() {
  liveVersions = null
  return {
    auth: 'signed_out' as AuthStatus,
    booted: false,
    booting: false,
    bootError: null,
    bootCanSignOut: false,
    liveError: null,
    profile: null,
    onboardingComplete: false,
    balance: 0,
    raffles: [],
    entries: [],
    transactions: [],
    rate: null,
    rateStatus: 'idle' as RateStatus,
    features: defaultFeatures(),
    welcomeBack: null,
    streak: null,
    unreadInbox: 0,
  }
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      auth: initialAuth(),
      signOutReason: null,
      authNotice: null,
      telegramOffer: null,
      booted: false,
      booting: false,
      bootError: null,
      bootCanSignOut: false,
      liveError: null,
      profile: null,
      onboardingComplete: false,
      balance: 0,
      raffles: [],
      entries: [],
      transactions: [],
      rate: null,
      rateStatus: 'idle',
      settings: { muted: false, music: false, swipeHintSeen: false },
      features: defaultFeatures(),
      welcomeBack: null,
      streak: null,
      unreadInbox: 0,

      async applyLive(live) {
        const { raffles, balance, features } = get()
        if (typeof live.unreadInbox === 'number' && live.unreadInbox !== get().unreadInbox) set({ unreadInbox: live.unreadInbox })
        // A feature switched on or off shows or hides its screens within seconds
        if (live.features && !sameFeatures(live.features, features)) {
          set({ features: live.features, ...(live.features.daily_streak ? {} : { streak: null }) })
        }
        const known = new Map(raffles.map((r) => [r.id, r]))
        const seen = liveVersions
        liveVersions = new Map(live.raffles.map((l) => [l.id, l.version]))
        // A raffle that appeared, disappeared, was drawn or was edited by an admin needs its full record.
        // The first poll after opening has nothing to compare with, so it reloads once. "Disappeared" is
        // judged against the last poll, not my list: my list also holds raffles the poll never carries
        // (drawn ones I entered that are over 30 days old or deleted), which must not reload every poll.
        const structural =
          seen === null ||
          [...seen.keys()].some((id) => !liveVersions?.has(id)) ||
          live.raffles.some((l) => {
            const k = known.get(l.id)
            return !k || (k.drawnAt ?? null) !== (l.drawnAt ?? null) || seen.get(l.id) !== l.version
          })
        if (structural) {
          // My entries too: a raffle deleted or archived by an admin leaves My entries with it
          const [next, entries] = await Promise.all([api.getRaffles(), api.getEntries()])
          // A raffle I entered that closed and vanished undrawn was refunded (too few entries to draw)
          const refunded = raffles.filter(
            (r) => !r.drawnAt && Date.parse(r.deadline) <= Date.now() && !next.some((n) => n.id === r.id) && get().entries.some((e) => e.raffleId === r.id),
          )
          set({ raffles: next, entries })
          for (const r of refunded) {
            useToast.getState().show(`${r.prizeName} did not get enough entries to be drawn. Your Raffs for it are back in your balance.`, 'info')
          }
        } else {
          const byId = new Map(live.raffles.map((l) => [l.id, l]))
          // Sales only ever add entries to a live raffle. The server answers polls from a cache a second or two old,
          // so a count lower than one already shown (say, from my own entry's reply) is older news: keep the higher.
          const countOf = (r: Raffle, l: LiveSnapshot['raffles'][number]) => Math.max(r.entriesCount, l.entriesCount)
          const changed = raffles.some((r) => {
            const l = byId.get(r.id)
            return !!l && (countOf(r, l) !== r.entriesCount || l.entriesTarget !== r.entriesTarget || l.deadline !== r.deadline)
          })
          if (changed) {
            set({
              raffles: raffles.map((r) => {
                const l = byId.get(r.id)
                return l ? { ...r, entriesCount: countOf(r, l), entriesTarget: l.entriesTarget, deadline: l.deadline } : r
              }),
            })
          }
        }
        if (live.balance !== balance) {
          // Money moved (an entry elsewhere, a referral payout, an approved credit): show the new lines too
          const [transactions, entries] = await Promise.all([api.getTransactions(), api.getEntries()])
          set({ balance: live.balance, transactions, entries })
        }
      },

      async refreshAll() {
        const data = await api.getBootstrap()
        set(fromBootstrap(data, get()))
        // The streak may have rolled over to a new day while the app was in the background
        if (get().features.daily_streak && get().streak) {
          get().loadStreak().catch((error: unknown) => console.warn('[streak] reload after returning failed', error))
        }
      },

      setLiveError(message) {
        if (get().liveError !== message) set({ liveError: message })
      },

      consumeWelcomeBack() {
        set({ welcomeBack: null })
      },

      async boot() {
        if (get().booting) return
        window.clearTimeout(bootRetryTimer)
        set({ booting: true, bootError: null })
        // Read now, so Telegram's launch data is held for the whole page load whatever boot decides
        heldTelegramInitData()
        try {
          // Never signed in on this browser: nothing to ask the server. Opened inside Telegram, the
          // player is asked "Continue as <name>?" first (spec 1.5.3; carry-forward 7: never silently)
          if (!refreshWorthTrying()) {
            set({ ...signedOutData(), signOutReason: get().signOutReason, telegramOffer: telegramOfferNow() })
            return
          }
          // call() refreshes the access token from the cookie first
          const data = await api.getBootstrap()
          bootFailures = 0
          bootRefusals = 0
          if (telegramInitData) {
            // A session already lives here: it is kept. Telegram's data could come from a link someone else made.
            console.info('[boot] opened from Telegram while signed in; keeping the session already on this device')
            telegramInitData = null
          }
          set({ ...fromBootstrap(data, get()), auth: 'signed_in', booted: true, booting: false, bootError: null, bootCanSignOut: false, telegramOffer: null })
        } catch (error) {
          if (isSignedOutError(error)) {
            bootRefusals = 0
            set({ ...signedOutData(), signOutReason: get().auth === 'signed_in' ? 'expired' : get().signOutReason, telegramOffer: telegramOfferNow() })
            return
          }
          // Offline, 429, 403 or 5xx: keep the session, say so, try again later (spec 8.1.4).
          // A suspended account or a repeated 403 will not cure itself: also offer to sign out here.
          const suspended = error instanceof ApiError && error.code === 'ACCOUNT_SUSPENDED'
          bootRefusals = error instanceof ApiError && error.code === 'FORBIDDEN' ? bootRefusals + 1 : 0
          const canSignOut = suspended || bootRefusals >= BOOT_REFUSALS_BEFORE_SIGN_OUT
          console.warn(suspended ? '[boot] the account is suspended' : '[boot] could not load; retrying', error instanceof ApiError ? error.code : 'network', error)
          bootFailures += 1
          const wait = Math.min(BOOT_RETRY_MAX_MS, BOOT_RETRY_FIRST_MS * 2 ** (bootFailures - 1))
          set({ booting: false, bootError: error instanceof Error ? error.message : 'Could not load Raffle Win.', bootCanSignOut: canSignOut })
          // A suspension is a decision, not a fault: asking again every minute would change nothing
          if (!suspended) bootRetryTimer = window.setTimeout(() => void get().boot(), wait)
        }
      },

      async afterSignIn() {
        // Whatever signed in, Telegram's launch data is no longer a question to ask
        telegramInitData = null
        set({ auth: 'signed_in', signOutReason: null, authNotice: null, telegramOffer: null, booted: false })
        bootFailures = 0
        bootRefusals = 0
        await get().boot()
      },

      async acceptTelegramSignIn() {
        const data = telegramInitData
        if (!data) {
          set({ telegramOffer: null })
          return
        }
        try {
          await api.signInWithTelegram(data)
        } catch (error) {
          // A network or server problem: keep the question open so the player can try again
          if (!(error instanceof ApiError) || error.code === 'SERVER_ERROR' || error.code === 'RATE_LIMITED') throw error
          // A definite no (unknown Telegram user, or the account has a password): say why, here and on
          // the sign-in screen, and stop asking
          telegramInitData = null
          const offer = get().telegramOffer
          set({ telegramOffer: { name: offer?.name ?? null, refused: error.message }, authNotice: error.message })
          return
        }
        await get().afterSignIn()
      },

      declineTelegramSignIn() {
        telegramInitData = null
        set({ telegramOffer: null })
      },

      sessionEnded() {
        if (signingOut) return
        const wasSignedIn = get().auth === 'signed_in'
        window.clearTimeout(bootRetryTimer)
        set({ ...signedOutData(), signOutReason: wasSignedIn ? 'expired' : get().signOutReason })
        if (wasSignedIn) useToast.getState().show('You were signed out. Sign in again to carry on.', 'info')
      },

      clearAuthNotice() {
        if (get().authNotice !== null) set({ authNotice: null })
      },

      setUnreadInbox(unread) {
        set({ unreadInbox: Math.max(0, unread) })
      },

      async saveKyc(input) {
        const profile = await api.saveKyc(input)
        set({ profile })
      },

      async completeOnboarding() {
        const res = await api.completeOnboarding()
        set({ onboardingComplete: res.onboardingComplete })
      },

      async refreshRate() {
        if (rateInFlight) return rateInFlight
        set({ rateStatus: 'loading' })
        rateInFlight = (async () => {
          try {
            const quote = await api.getRate()
            const valid = isRateValid(quote)
            if (!valid) rateRetryAt = Date.now() + RATE_RETRY_WHEN_STALE_MS
            set({ rate: quote, rateStatus: valid ? 'ready' : 'expired' })
          } catch (error) {
            console.warn('[rate] fetch failed; trying again in 30 s', error)
            rateRetryAt = Date.now() + RATE_RETRY_AFTER_ERROR_MS
            set({ rateStatus: 'error' })
          } finally {
            rateInFlight = null
          }
        })()
        return rateInFlight
      },

      tickRate(now) {
        const { rate, rateStatus } = get()
        if (rateInFlight) return
        if (rateStatus === 'ready' && rate && now >= rate.expiresAt) {
          set({ rateStatus: 'expired' })
          void get().refreshRate()
        } else if (rateStatus === 'idle' || ((rateStatus === 'error' || rateStatus === 'expired') && now >= rateRetryAt)) {
          void get().refreshRate()
        }
      },

      async refreshRaffles() {
        const raffles = await api.getRaffles()
        set({ raffles })
      },

      async enterRaffle(raffleId, qty, idempotencyKey, priceRaffs) {
        const res = await api.enterRaffle({ raffleId, qty, idempotencyKey, priceRaffs })
        set((s) => ({
          balance: res.balance,
          raffles: s.raffles.map((r) => (r.id === res.raffle.id ? res.raffle : r)),
          entries: [res.entry, ...s.entries],
          transactions: [res.transaction, ...s.transactions],
        }))
        return res
      },

      async redeemVoucher(code) {
        const res = await api.redeemVoucher(code)
        set({ balance: res.balance })
        api.getTransactions().then(
          (transactions) => set({ transactions }),
          (error: unknown) => console.warn('[voucher] could not reload transactions after redeeming', error),
        )
        return res
      },

      async updateProfile(patch) {
        const profile = await api.updateProfile(patch)
        set({ profile })
      },

      setProfile(profile) {
        set({ profile })
      },


      async updateContactPrefs(prefs) {
        const profile = await api.updateContactPrefs(prefs)
        set({ profile })
      },

      async refreshProfile() {
        const profile = await api.getProfile()
        set({ profile })
        return profile
      },

      async setReminders(on) {
        const profile = await api.setReminders(on)
        set({ profile })
      },

      async loadStreak() {
        if (streakInFlight) return streakInFlight
        streakInFlight = api
          .getStreak()
          .then((streak) => {
            set({ streak })
            return streak
          })
          .finally(() => {
            streakInFlight = null
          })
        return streakInFlight
      },

      async claimStreak() {
        const res = await api.claimStreak()
        set({ streak: res.state, balance: res.balance })
        // Show the bonus line in the history (setting the balance stops the live poll from doing it)
        api.getTransactions().then(
          (transactions) => set({ transactions }),
          (error: unknown) => console.warn('[streak] could not reload transactions after a claim', error),
        )
        return { raffs: res.raffs, state: res.state }
      },

      async sendRaffs(req) {
        const res = await api.sendRaffs(req)
        set({ balance: res.balance })
        api.getTransactions().then(
          (transactions) => set({ transactions }),
          (error: unknown) => console.warn('[transfer] could not reload transactions after sending', error),
        )
        return res
      },

      async signOut() {
        signingOut = true
        window.clearTimeout(bootRetryTimer)
        try {
          // Never rejects: whatever the server says, this device is signed out
          await api.signOut()
        } finally {
          signingOut = false
          set({ ...signedOutData(), signOutReason: 'user', authNotice: null, telegramOffer: null })
        }
      },

      setMuted(muted) {
        set((s) => ({ settings: { ...s.settings, muted } }))
        sound.setMuted(muted)
      },

      setMusic(music) {
        set((s) => ({ settings: { ...s.settings, music } }))
        sound.setMusicEnabled(music)
      },

      markSwipeHintSeen() {
        set((s) => ({ settings: { ...s.settings, swipeHintSeen: true } }))
      },

      setHideBalance(hidden) {
        set((s) => ({ settings: { ...s.settings, hideBalance: hidden } }))
      },
    }),
    {
      name: 'raffwin.settings.v1',
      partialize: (state) => ({ settings: state.settings }),
      onRehydrateStorage: () => (state) => {
        if (!state) return
        sound.muted = state.settings.muted
        sound.musicEnabled = state.settings.music
      },
    },
  ),
)

/* ----------------------------------------------------------------------------
 * Derived data
 * Note: selectors passed to useAppStore must return stable references (Zustand
 * v5 uses useSyncExternalStore). Anything that builds a new array/object goes
 * through useMemo in a hook instead.
 * -------------------------------------------------------------------------- */

export interface Win {
  raffle: Raffle
  slot: WinnerSlot
}

export function getMyWins(raffles: Raffle[], username: string | null | undefined): Win[] {
  if (!username) return []
  return raffles
    .filter((r) => r.drawnAt && r.winners.some((w) => w.username === username))
    .map((r) => ({ raffle: r, slot: r.winners.find((w) => w.username === username) as WinnerSlot }))
    .sort((a, b) => new Date(b.raffle.drawnAt as string).getTime() - new Date(a.raffle.drawnAt as string).getTime())
}

/** The signed-in user's wins, memoised on the raffle list and username. */
export function useMyWins(): Win[] {
  const raffles = useAppStore((s) => s.raffles)
  const username = useAppStore((s) => s.profile?.username ?? null)
  return useMemo(() => getMyWins(raffles, username), [raffles, username])
}

/* The server ended the session (a refused refresh, from any request): sign out here too */
onSessionEnded(() => useAppStore.getState().sessionEnded())

/* Back online while boot is waiting to retry: try at once instead of waiting out the back-off */
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    const { bootError, booting, boot } = useAppStore.getState()
    if (bootError && !booting) void boot()
  })
}
