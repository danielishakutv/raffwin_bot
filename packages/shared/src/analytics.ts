/**
 * Analytics (owner, 12 Dec): what the app records about how players use it,
 * for the admin Analytics tab. Only first-party actions inside Raffle Win;
 * nothing is sent anywhere else.
 */

/** In-app actions. 'open' is written by the server when a visit starts; the app sends the rest */
export const PLAYER_EVENT_KINDS = ['open', 'screen', 'raffle_view', 'enter_open', 'whatsapp_click', 'invite_share'] as const
export type PlayerEventKind = (typeof PLAYER_EVENT_KINDS)[number]

/** What the app may send (never 'open') */
export const CLIENT_EVENT_KINDS = ['screen', 'raffle_view', 'enter_open', 'whatsapp_click', 'invite_share'] as const
export type ClientEventKind = (typeof CLIENT_EVENT_KINDS)[number]

/** Screens the app reports, by name rather than path */
export const SCREENS = ['home', 'raffles', 'wallet', 'topup', 'topup_done', 'profile', 'history', 'entries', 'wins', 'security', 'referrals', 'kyc', 'inbox'] as const
export type ScreenName = (typeof SCREENS)[number]

export interface ClientEvent {
  kind: ClientEventKind
  /** A raffle id, for raffle_view and enter_open */
  refId?: string
  /** The screen, or which button */
  source?: string
}

/** At most this many events per player per day are kept */
export const EVENTS_PER_DAY_CAP = 1500
/** A gap this long starts a new visit */
export const VISIT_GAP_MS = 30 * 60_000
/** Analytics days are Lagos days */
export const ANALYTICS_TZ = 'Africa/Lagos'
