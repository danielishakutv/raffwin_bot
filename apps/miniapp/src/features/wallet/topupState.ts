/**
 * Small pieces of the in-app top-up (docs/WEB-APP-SPEC.md 5.3 and 8.2) that
 * more than one screen needs: whether buying is available right now (the
 * "Add Raffs" buttons hide when it is not), the payment the player last
 * started on this device (so the "payment done" screen still knows the order
 * when Paystack returns without a reference), and the amount that covers a
 * shortfall in the entry sheet.
 */
import { useEffect, useState } from 'react'
import { isTopupReference, topupBaseRaffs, topupQuote, type TopupTerms } from '@raffwin/shared'
import type { TopupOptions } from '@raffwin/shared/topup'
import { getTopupOptions } from '@/api/topup'
import { useAppStore } from '@/store/useAppStore'

/* Is buying available? ------------------------------------------------------------ */

/** Long enough to spare a request on every screen, short enough that a switch flipped in the admin shows soon */
const ENABLED_KEEP_MS = 60_000
let enabledCache: { userId: string; at: number; value: Promise<boolean> } | null = null

/**
 * Whether the "Add Raffs" buttons show. False while it cannot be told (the
 * options could not be read): a button that leads to "not available" is worse
 * than the voucher path the player already has.
 */
export function loadTopupEnabled(userId: string): Promise<boolean> {
  if (!enabledCache || enabledCache.userId !== userId || Date.now() - enabledCache.at > ENABLED_KEEP_MS) {
    const value = getTopupOptions().then(
      (o) => o.enabled,
      (error: unknown) => {
        console.warn('[topup] could not read whether buying is available; hiding Add Raffs for now', error)
        enabledCache = null
        return false
      },
    )
    enabledCache = { userId, at: Date.now(), value }
  }
  return enabledCache.value
}

/** The top-up screen read fresh options: every "Add Raffs" button follows them */
export function rememberTopupOptions(userId: string, options: TopupOptions): void {
  enabledCache = { userId, at: Date.now(), value: Promise.resolve(options.enabled) }
}

/** True once buying Raffs in the app is known to be available for this player */
export function useTopupEnabled(): boolean {
  const userId = useAppStore((s) => s.profile?.id ?? null)
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    if (!userId) {
      setEnabled(false)
      return
    }
    let live = true
    void loadTopupEnabled(userId).then((value) => {
      if (live) setEnabled(value)
    })
    return () => {
      live = false
    }
  }, [userId])
  return enabled
}

/* The payment started on this device ---------------------------------------------- */

const PENDING_KEY = 'raffwin.topup.pending'
/** Paystack keeps an unpaid page for a day; after that the order is abandoned anyway */
const PENDING_KEEP_MS = 24 * 60 * 60 * 1000

export interface PendingTopup {
  reference: string
  naira: number
  raffs: number
  /** Where "Back to ..." goes once the Raffs arrive (e.g. the raffle the player was entering) */
  returnTo: string | null
  startedAt: number
}

export function rememberPendingTopup(p: PendingTopup): void {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(p))
  } catch (error) {
    // Storage blocked: the payment still works, the done page just needs Paystack's ?reference=
    console.warn('[topup] could not remember the started payment on this device', error)
  }
}

export function readPendingTopup(): PendingTopup | null {
  try {
    const raw = localStorage.getItem(PENDING_KEY)
    if (!raw) return null
    const p = JSON.parse(raw) as Partial<PendingTopup>
    const fresh = typeof p.startedAt === 'number' && Date.now() - p.startedAt < PENDING_KEEP_MS
    if (!fresh || !isTopupReference(p.reference) || typeof p.naira !== 'number' || typeof p.raffs !== 'number') {
      localStorage.removeItem(PENDING_KEY)
      return null
    }
    return { reference: p.reference, naira: p.naira, raffs: p.raffs, returnTo: safeReturn(p.returnTo), startedAt: p.startedAt as number }
  } catch (error) {
    console.warn('[topup] the remembered payment is unreadable; ignoring it', error)
    return null
  }
}

/** The payment reached an end (credited, refused, refunded): nothing left to come back to */
export function forgetPendingTopup(reference: string): void {
  try {
    const p = readPendingTopup()
    if (p && p.reference === reference) localStorage.removeItem(PENDING_KEY)
  } catch (error) {
    console.warn('[topup] could not forget the finished payment', error)
  }
}

/** Only an in-app path is followed; anything else (another site, //host) is dropped */
export function safeReturn(value: unknown): string | null {
  return typeof value === 'string' && /^\/[a-z0-9/_-]*$/i.test(value) && !value.startsWith('//') ? value : null
}

/** The options as the shared top-up maths takes them (the price lives under `rate`) */
export function termsOf(o: TopupOptions): TopupTerms {
  return { nairaPerRaffKobo: o.rate.nairaPerRaffKobo, packages: o.packages, minNaira: o.minNaira, maxNaira: o.maxNaira }
}

/* Covering a shortfall ------------------------------------------------------------- */

export interface Suggestion {
  /** A package amount, or null to type `naira` as another amount */
  packageNaira: number | null
  naira: number
}

/**
 * The amount to preselect when the player arrives needing `needRaffs` more:
 * the smallest package that covers it (bonus included), else the smallest
 * whole-naira amount that does, held inside the limits. Null when nothing
 * within the limits covers it (the player then picks).
 */
export function amountCovering(needRaffs: number, terms: TopupTerms): Suggestion | null {
  if (!Number.isSafeInteger(needRaffs) || needRaffs <= 0) return null
  const fitting = [...terms.packages]
    .sort((a, b) => a.naira - b.naira)
    .find((p) => {
      const q = topupQuote(p.naira, terms)
      return q.ok && q.raffs >= needRaffs
    })
  if (fitting) return { packageNaira: fitting.naira, naira: fitting.naira }
  // ceil(need * price / 100) naira buys at least `need` base Raffs; check it, since the maths floors
  let naira = Math.max(terms.minNaira, Math.ceil((needRaffs * terms.nairaPerRaffKobo) / 100))
  if (topupBaseRaffs(naira, terms.nairaPerRaffKobo) < needRaffs) naira += 1
  if (naira > terms.maxNaira) return null
  return { packageNaira: null, naira }
}
