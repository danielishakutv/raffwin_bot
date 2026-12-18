/**
 * RETIRING: a no-op shim. Raffle Win is a web app now; index.html loads no
 * Telegram script, so there is never a Telegram bridge to talk to.
 *
 * It keeps the old exports (docs/WEB-APP-SPEC.md 8.6) only so screens that are
 * not converted yet still compile: getWebApp() is always null,
 * isInsideTelegram() always false, requestContact() always 'unsupported'.
 * New code uses services/platform.ts. A page opened inside Telegram is
 * recognised by its #tgWebAppData fragment instead (services/launch.ts).
 */
import { openExternal as openExternalLink } from './platform'

export interface TelegramThemeParams {
  bg_color?: string
  text_color?: string
  hint_color?: string
  link_color?: string
  button_color?: string
  button_text_color?: string
  secondary_bg_color?: string
}

export interface TelegramUser {
  id: number
  first_name: string
  last_name?: string
  username?: string
  language_code?: string
  photo_url?: string
}

/** Storage calls the admin client still names; never available in the web build */
export interface SecureStorage {
  setItem(key: string, value: string, callback?: (error: string | null, stored?: boolean) => void): void
  getItem(key: string, callback: (error: string | null, value?: string | null, canRestore?: boolean) => void): void
  removeItem(key: string, callback?: (error: string | null, removed?: boolean) => void): void
}

/** The shape the old code was written against. Nothing in the web build ever provides one. */
export interface TelegramWebApp {
  initData: string
  initDataUnsafe: { user?: TelegramUser; start_param?: string }
  version: string
  platform: string
  colorScheme: 'light' | 'dark'
  themeParams: TelegramThemeParams
  close(): void
  openLink(url: string): void
  openTelegramLink(url: string): void
  isVersionAtLeast?(version: string): boolean
  SecureStorage?: SecureStorage
  DeviceStorage?: SecureStorage
  BackButton?: { show(): void; hide(): void; onClick(cb: () => void): void; offClick(cb: () => void): void }
  HapticFeedback?: unknown
  onEvent(event: string, cb: () => void): void
  offEvent(event: string, cb: () => void): void
}

export type ContactShare =
  | { status: 'shared'; proof: string; phone: string }
  | { status: 'cancelled' }
  /** Always the answer now: there is no Telegram to share a contact from */
  | { status: 'unsupported' }
  | { status: 'no_proof' }

/** Always 'unsupported': the web adds a phone with a code (api/account.ts startContactChange) */
export function requestContact(): Promise<ContactShare> {
  return Promise.resolve({ status: 'unsupported' })
}

/** Always null in the web build */
export function getWebApp(): TelegramWebApp | null {
  return null
}

/** Always false in the web build */
export function isInsideTelegram(): boolean {
  return false
}

/** Always null in the web build */
export function getTelegramUser(): TelegramUser | null {
  return null
}

/** Nothing to set up: the theme colour is in index.html and the web manifest */
export function initTelegram(): void {}

/** Opens a link in a new tab (services/platform.ts) */
export function openExternal(url: string): void {
  openExternalLink(url)
}
