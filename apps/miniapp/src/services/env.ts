/**
 * Typed access to build-time environment variables.
 * Everything here is baked into the client bundle at build time, so it must
 * never contain secrets. See .env.example for the full list.
 */
export type AppEnv = 'development' | 'staging' | 'production'

function readAppEnv(): AppEnv {
  const raw = (import.meta.env.VITE_APP_ENV ?? 'development').toLowerCase()
  if (raw === 'production' || raw === 'staging') return raw
  return 'development'
}

const appEnv = readAppEnv()

export const env = {
  appEnv,
  isProduction: appEnv === 'production',
  isStaging: appEnv === 'staging',
  isDevelopment: appEnv === 'development',
  /**
   * The old Telegram bot, without the @. Only the admin's LIVE/TEST banner and
   * the claim screens still name it; GET /v1/public/config is the live answer
   * to "is the bot still running".
   */
  botUsername: (import.meta.env.VITE_BOT_USERNAME ?? 'raffwin_bot').replace(/^@/, ''),
  version: import.meta.env.VITE_APP_VERSION ?? '0.0.0',
  basePath: import.meta.env.BASE_URL,
  /**
   * Base URL of the Raffle Win API: /api on the same host. Development uses
   * /api too, and the Vite dev server proxies it to the local API.
   */
  apiUrl: (import.meta.env.VITE_API_URL ?? '/api').trim().replace(/\/+$/, ''),
  /**
   * Where the desktop admin lives, e.g. https://super.example.com/ (live build only).
   * Empty: the admin opens at /admin on whatever host serves the app.
   */
  adminUrl: (import.meta.env.VITE_ADMIN_URL ?? '').trim(),
} as const

/** Retiring: the old bot's chat link, used only by screens not yet converted to the web. */
export const botLink = `https://t.me/${env.botUsername}`
