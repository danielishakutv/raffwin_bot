/**
 * Points the old bot at this deployment in its moved state (spec 3.6): two
 * commands (/start and /help, both answer with the move notice), the menu
 * button back to the command list (there is no Mini App to open any more),
 * and the webhook (with its secret). Run once per environment after deploying:
 *
 *   node --env-file=.env dist/setup-bot.js
 *
 * Reads BOT_TOKEN, PUBLIC_APP_URL and TELEGRAM_WEBHOOK_SECRET from the env
 * file; prints what Telegram reports back, never the token. Without a bot
 * token there is nothing to set up, and it says so.
 */
import { pino } from 'pino'
import { createBot, configureBot } from '../bot/bot'
import { loadConfig } from '../config'

async function main() {
  const config = loadConfig()
  if (!config.BOT_TOKEN || !config.PUBLIC_APP_URL || !config.TELEGRAM_WEBHOOK_SECRET) {
    console.error('BOT_TOKEN, PUBLIC_APP_URL and TELEGRAM_WEBHOOK_SECRET must be set in the env file. Without a bot token the API runs with no bot at all.')
    process.exit(2)
  }
  const appUrl = config.PUBLIC_APP_URL
  const webhookUrl = new URL('api/telegram/webhook', appUrl).toString()
  const bot = createBot({ token: config.BOT_TOKEN, appUrl, envLabel: config.NODE_ENV, log: pino({ level: 'warn' }) })
  const me = await bot.api.getMe()
  await configureBot(bot, { webhookUrl, secret: config.TELEGRAM_WEBHOOK_SECRET })
  const info = await bot.api.getWebhookInfo()
  console.log(
    [
      `bot:            @${me.username}`,
      'commands:       /start, /help (both answer: Raffle Win now lives on the web)',
      'menu button:    the command list (no Mini App)',
      `webhook:        ${info.url}`,
      `pending:        ${info.pending_update_count}`,
      `last error:     ${info.last_error_message ?? 'none'}`,
      '',
      'Still to do by hand in @BotFather (Bot Settings > Configure Mini App):',
      '  switch the Main Mini App off, so the profile no longer offers to open it.',
    ].join('\n'),
  )
  if (me.username?.toLowerCase() !== config.BOT_USERNAME.toLowerCase()) {
    console.error(`\nWARNING: BOT_USERNAME is ${config.BOT_USERNAME} but the token belongs to @${me.username}.`)
    process.exit(1)
  }
}

main().catch((error: unknown) => {
  console.error('bot setup failed:', error instanceof Error ? error.message : error)
  process.exit(1)
})
