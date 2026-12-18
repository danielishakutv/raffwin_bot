/**
 * In-app actions for the admin Analytics tab: which screens players open,
 * which raffles they look at, Enter sheets opened, WhatsApp and invite taps.
 * Batched and sent to our own API only; nothing goes to any third party.
 * Visits are counted by the server when the app opens, not here.
 */
import { SCREENS, type ClientEvent, type ScreenName } from '@raffwin/shared'
import { call, refreshWorthTrying } from '@/api/session'

const FLUSH_MS = 8_000
const FLUSH_AT = 20
/** The API takes at most 25 a request */
const BATCH = 25
/** Never hold more than this while offline */
const MAX_QUEUE = 200

let queue: ClientEvent[] = []
let timer: number | null = null
let sending = false
let lastScreen: string | null = null

async function flush(): Promise<void> {
  if (timer !== null) {
    window.clearTimeout(timer)
    timer = null
  }
  if (sending || queue.length === 0) return
  sending = true
  const batch = queue.slice(0, BATCH)
  queue = queue.slice(BATCH)
  try {
    await call('POST', '/v1/events', { events: batch })
  } catch (e) {
    // Analytics must never get in a player's way: note it, put the batch back once, carry on
    console.warn(`analytics: ${batch.length} event(s) not sent`, e)
    queue = [...batch, ...queue].slice(0, MAX_QUEUE)
  } finally {
    sending = false
  }
  if (queue.length >= FLUSH_AT) void flush()
  else schedule()
}

function schedule() {
  if (timer === null && queue.length > 0) timer = window.setTimeout(() => void flush(), FLUSH_MS)
}

export function track(event: ClientEvent): void {
  // Signed-out visitors are not tracked: the events route needs a session
  if (!refreshWorthTrying()) return
  queue.push(event)
  if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE)
  if (queue.length >= FLUSH_AT) void flush()
  else schedule()
}

const SCREEN_OF: [RegExp, ScreenName][] = [
  [/^\/home/, 'home'],
  [/^\/raffles/, 'raffles'],
  [/^\/wallet\/topup\/done/, 'topup_done'],
  [/^\/wallet\/topup/, 'topup'],
  [/^\/wallet/, 'wallet'],
  [/^\/profile\/security/, 'security'],
  [/^\/profile\/history/, 'history'],
  [/^\/profile\/entries/, 'entries'],
  [/^\/profile\/wins/, 'wins'],
  [/^\/profile/, 'profile'],
  [/^\/referrals/, 'referrals'],
  [/^\/kyc/, 'kyc'],
  [/^\/inbox/, 'inbox'],
]

/** A screen view, once per change of screen (opening a raffle's sheet is not a new screen). */
export function trackScreen(pathname: string): void {
  const screen = SCREEN_OF.find(([re]) => re.test(pathname))?.[1]
  if (!screen || !SCREENS.includes(screen) || screen === lastScreen) return
  lastScreen = screen
  track({ kind: 'screen', source: screen })
}

if (typeof document !== 'undefined') {
  // Send what is queued when the player leaves or the app goes to the background
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flush()
  })
}
