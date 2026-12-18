/**
 * The old Telegram bot (spec 3.6). Raffle Win now lives on the web; the bot
 * stays only as a bridge for the people who joined on Telegram. Served by the
 * API as a webhook, and only when a bot token is configured.
 *
 * Every command and every message gets the move notice, "Raffle Win now lives
 * on the web", with one URL button:
 *   a Telegram account with no password yet   its own one-time account link
 *                                             (claim#t=..., minted for this reply)
 *   an account that has a password            the sign-in page
 *   someone with no account                   the sign-up page, carrying the
 *                                             referral code of /start ref_<code>
 *
 * Still registered, because they keep state right or answer buttons already
 * in chats: the reminders on/off button, blocking and unblocking the bot, and
 * the admin "Forgot a password?" button, which now mints nothing and points
 * to the email reset on the admin site. Retired (no longer registered): /phone
 * and shared contacts, and the hidden admin sign-in command with its chat flow.
 */
import { Bot, InlineKeyboard, type Context, type Transformer } from 'grammy'
import type { UserFromGetMe } from 'grammy/types'
import type { Logger } from 'pino'
import { eq } from 'drizzle-orm'
import { parseStartParam } from '@raffwin/shared'
import type { AppContext } from '../context'
import { users } from '../db/schema'
import { mintClaimLink } from '../services/messaging/claim-links'
import { installAdminResetButton } from './admin-login'
import { botStarted, installEngagement } from './engagement-bot'

export interface BotOptions {
  token: string
  appUrl: string
  envLabel: string
  log: Logger
  /** The database and config: needed for the per-player link and the chat-state handlers */
  app?: AppContext
  /** Tests only: skip getMe and intercept every Bot API call */
  testing?: { botInfo: UserFromGetMe; transformer: Transformer }
}

export const MOVE_HEADLINE = 'Raffle Win now lives on the web'

export interface MoveNotice {
  text: string
  button: { label: string; url: string }
}

/** A page on the web app */
function page(appUrl: string, path: string): string {
  return new URL(path, appUrl).toString()
}

/**
 * What this Telegram user is told, and where the button goes. Mints a fresh
 * account link for an unclaimed account on every call (voiding its earlier
 * bot links), so the newest reply is the one that works.
 */
export async function moveNotice(app: AppContext | undefined, appUrl: string, telegramId: number, startPayload = ''): Promise<MoveNotice> {
  const head = `<b>${MOVE_HEADLINE}</b>`
  const start = parseStartParam(startPayload.trim())
  const [account] = app
    ? await app.db.select({ id: users.id, status: users.status, passwordHash: users.passwordHash }).from(users).where(eq(users.telegramId, telegramId))
    : []

  if (!account) {
    const ref = start?.kind === 'referral' ? start.code : null
    return {
      text: [head, '', 'Create your Raffle Win account on the web with your phone number or email. Enter raffles for phones, laptops, TVs and more, and watch every draw live.'].join('\n'),
      // The referral code travels in the link (spec 1.7): /r/<code> stores it and opens sign-up
      button: { label: 'Create my account', url: ref ? page(appUrl, `/r/${encodeURIComponent(ref)}`) : page(appUrl, '/signup') },
    }
  }
  if (account.passwordHash === null && account.status === 'active' && app) {
    const link = await mintClaimLink(app, app.db, { userId: account.id, source: 'bot', appUrl })
    if (link) {
      return {
        text: [
          head,
          '',
          'Your Raffle Win account, with your balance, entries and history, is waiting there. Tap the button to set a password for it. Then sign in on the web with your phone number or email.',
          '',
          '<i>The button is yours alone: it works once, for 14 days. Do not share it.</i>',
        ].join('\n'),
        button: { label: 'Set up my account', url: link.url },
      }
    }
  }
  return {
    text: [head, '', 'Sign in on the web with your phone number or email and your password. Your balance, entries and history are all there.'].join('\n'),
    button: { label: 'Sign in', url: page(appUrl, '/signin') },
  }
}

export function createBot(opts: BotOptions): Bot {
  const bot = new Bot(opts.token, opts.testing ? { botInfo: opts.testing.botInfo } : {})
  if (opts.testing) bot.api.config.use(opts.testing.transformer)
  const envNote = opts.envLabel === 'production' ? '' : `\n\n<i>Test environment: no real money.</i>`

  const reply = async (ctx: Context, payload = '') => {
    if (!ctx.from || ctx.chat?.type !== 'private') return
    const notice = await moveNotice(opts.app, opts.appUrl, ctx.from.id, payload)
    await ctx.reply(notice.text + envNote, { parse_mode: 'HTML', reply_markup: new InlineKeyboard().url(notice.button.label, notice.button.url) })
  }

  bot.command('start', async (ctx) => {
    // Pressing Start again after blocking the bot makes the player reachable again
    if (opts.app && ctx.from) await botStarted(opts.app, ctx.from.id)
    await reply(ctx, ctx.match)
  })

  if (opts.app) {
    // The old "Forgot a password?" button mints no link any more (review E2E-4, WEB-10): its link opened the
    // player app, which cannot use it, and put a live token in a logged query string. A press is told that
    // admin resets go by email on the admin site, with a button to it.
    installAdminResetButton(bot, opts.app, opts.appUrl)
    installEngagement(bot, opts.app)
  }

  // Every other command (/help, /phone, /rules, the old admin command, ...) and every message
  bot.on('message', async (ctx) => {
    // Service messages (write_access_allowed is handled before this) are not someone writing to the bot
    if (ctx.message.write_access_allowed || ctx.message.pinned_message) return
    await reply(ctx)
  })

  // A button from an old message the bot no longer knows (the old admin sign-in, ...)
  bot.on('callback_query:data', async (ctx) => {
    await ctx.answerCallbackQuery({ text: `${MOVE_HEADLINE}.` })
    await reply(ctx)
  })

  bot.catch((err) => {
    opts.log.error({ err: err.error, updateId: err.ctx.update.update_id }, 'bot update failed')
  })

  return bot
}

/**
 * One-time setup per environment for the moved bot: two commands, the menu
 * button back to the command list (there is no Mini App to open any more), and
 * the webhook without the update types nothing handles.
 */
export async function configureBot(bot: Bot, opts: { webhookUrl: string; secret: string }): Promise<void> {
  await bot.api.setMyCommands([
    { command: 'start', description: 'Where Raffle Win lives now' },
    { command: 'help', description: 'Where Raffle Win lives now' },
  ])
  await bot.api.setChatMenuButton({ menu_button: { type: 'commands' } })
  await bot.api.setWebhook(opts.webhookUrl, {
    secret_token: opts.secret,
    allowed_updates: ['message', 'callback_query', 'my_chat_member'],
    drop_pending_updates: false,
  })
}
