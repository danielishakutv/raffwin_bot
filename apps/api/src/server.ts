/**
 * Process entry point: config, database, logger, HTTP server, clean shutdown.
 *   development:  pnpm --filter @raffwin/api dev
 *   production:   node dist/server.js   (PM2 cluster, behind Apache)
 */
import { pino } from 'pino'
import { createApp } from './app'
import { eq } from 'drizzle-orm'
import { loadConfig, startupWarnings } from './config'
import { createDb } from './db/client'
import { adminMasterSecret } from './db/schema'
import { Api } from 'grammy'
import type { InlineKeyboardButton } from 'grammy/types'
import type { AppContext, SendTelegram } from './context'
import type { NotificationButton } from './db/schema'
import { AccessTokens } from './lib/access-token'
import { withChannels } from './lib/channels'
import { loggerOptions } from './lib/logger'
import { SharedCache } from './lib/shared-cache'
import { termiiSender } from './providers/termii'
import { zeptoMailSender } from './providers/zeptomail'
import { startWorkers } from './services/worker'

const config = loadConfig()
// Spec 8.1.16: the redact list (headers, Set-Cookie, body fields and the one-level wildcards) lives in
// lib/logger.ts, so the test that checks it checks exactly what this process uses
const log = pino(loggerOptions(config))

const handle = createDb(config.DATABASE_URL, {
  // A PostgreSQL restart ends idle connections; without this the process exited (8 Dec 2026)
  onPoolError: (info, err) => log.warn({ err, pgCode: info.code }, 'database connection lost; the pool will reconnect'),
})
// A hung Telegram call must not hold the outbox sender's transaction (and its advisory lock) for minutes.
// No BOT_TOKEN (optional since the web app): no bot client, and nothing is sent on Telegram.
const botApi = config.BOT_TOKEN ? new Api(config.BOT_TOKEN, { timeoutSeconds: 15 }) : null

function toInlineButton(b: NotificationButton): InlineKeyboardButton {
  if (b.url) return { text: b.text, url: b.url }
  if (b.webApp) return { text: b.text, web_app: { url: b.webApp } }
  return { text: b.text, callback_data: b.callbackData ?? b.text }
}

/** Rejects with grammY's GrammyError (error_code, description, parameters) for the outbox to classify. */
function telegramSender(api: Api): SendTelegram {
  return async (chatId, text, opts = {}) => {
    const message = await api.sendMessage(chatId, text, {
      parse_mode: opts.html ? 'HTML' : undefined,
      reply_markup: opts.buttons?.length ? { inline_keyboard: opts.buttons.map((row) => row.map(toInlineButton)) } : undefined,
      disable_notification: opts.silent,
      link_preview_options: { is_disabled: true },
    })
    return { messageId: message.message_id }
  }
}

/**
 * Channels (spec 3.1): Telegram only with a bot token; text messages and
 * email always have a sender, which reads its provider settings from the
 * integrations table on each send (providers/termii.ts, providers/zeptomail.ts)
 * and refuses with ProviderError 'not_configured' while there are none.
 */
const ctx: AppContext = withChannels({
  config,
  db: handle.db,
  log,
  tokens: new AccessTokens(config.JWT_SECRET, config.ACCESS_TOKEN_TTL_SECONDS),
  now: Date.now,
  sendTelegram: botApi ? telegramSender(botApi) : undefined,
  cache: config.LIVE_CACHE_MS > 0 ? new SharedCache(config.LIVE_CACHE_MS) : undefined,
})
// The senders need the finished context (database, cache, log), so they are put on after it is built
ctx.channels.sms = termiiSender(ctx)
ctx.channels.email = zeptoMailSender(ctx)
if (!botApi) log.info('no BOT_TOKEN: Telegram is off (no bot webhook, no Telegram messages)')
// Missing settings turn features off without an error anywhere else: say so where the deployer looks
for (const warning of startupWarnings(config)) log.warn({ startup: true }, warning)
if (!config.ADMIN_MASTER_PASSWORD_HASH) {
  // The master password may instead be stored in the database (admin:set-master)
  handle.db
    .select({ id: adminMasterSecret.id })
    .from(adminMasterSecret)
    .where(eq(adminMasterSecret.id, 'master'))
    .then(
      (rows) => {
        if (!rows.length) log.warn({ startup: true }, 'No admin master password (ADMIN_MASTER_PASSWORD_HASH or admin:set-master): admin sign-in on the web answers NOT_READY.')
      },
      (err: unknown) => log.warn({ err, startup: true }, 'could not check for an admin master password at start'),
    )
}
const app = createApp(ctx)

let stopWorkers: (() => Promise<void>) | null = null
const server = app.listen(config.PORT, config.HOST, () => {
  log.info(`listening on http://${config.HOST}:${config.PORT} (${config.NODE_ENV}, commit ${config.GIT_COMMIT})`)
  if (config.WORKERS === 'on') stopWorkers = startWorkers(ctx)
  else log.info('WORKERS=off: this process sends no bot messages and runs no scheduler')
})

function shutdown(signal: string) {
  log.info(`${signal}: closing`)
  // Workers finish their tick (no message left half-recorded) before the pool closes
  const workersDone = (stopWorkers ? stopWorkers() : Promise.resolve()).catch((err: unknown) =>
    log.error({ err }, 'stopping workers failed'),
  )
  server.close((error) => {
    if (error) log.error({ err: error }, 'http server close failed')
    workersDone
      .then(() => handle.close())
      .catch((err: unknown) => log.error({ err }, 'database pool close failed'))
      .finally(() => process.exit(error ? 1 : 0))
  })
  // PM2 sends SIGKILL after its own timeout; leave before that with a reason in the log
  setTimeout(() => {
    log.error('shutdown took longer than 10s, exiting')
    process.exit(1)
  }, 10_000).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
