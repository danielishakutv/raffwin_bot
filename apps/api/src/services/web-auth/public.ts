/**
 * What anyone may read without signing in (spec 1.4, 5.1 and 8.3.2):
 *
 *   publicConfig     which sign-up channels work, whether top-up is on, the
 *                    environment and the old bot's username (cached 30 s)
 *   publicRaffles    the signed-in raffle list with nothing personal in it:
 *   publicRaffle     no entrant usernames (cached 5 s)
 *   unsubscribe      the one-click link in a marketing email: turns
 *                    contact_email off for the player the signed token names
 *
 * The caches are per context (one per process), small and short: a crowd
 * opening the landing page at once costs one build per 5 seconds.
 */
import { eq, sql } from 'drizzle-orm'
import type { PublicConfig, PublicRaffle, Raffle } from '@raffwin/shared'
import type { AppContext } from '../../context'
import { users } from '../../db/schema'
import { HttpError } from '../../lib/http-error'
import { signToken, UNSUBSCRIBE_PURPOSE, verifyToken } from '../../lib/signed-token'
import { getPaystack } from '../integrations'
import { getForPlayer, listForPlayer } from '../raffles'
import { channelWorks } from './delivery'

export const CONFIG_CACHE_MS = 30_000
export const RAFFLES_CACHE_MS = 5_000

type Entry = { at: number; value: Promise<unknown> }
const caches = new WeakMap<AppContext, Map<string, Entry>>()

/** Memoises `build` under `key` for `ttlMs` (a failed build is forgotten at once) */
function cached<T>(ctx: AppContext, key: string, ttlMs: number, build: () => Promise<T>): Promise<T> {
  let map = caches.get(ctx)
  if (!map) {
    map = new Map()
    caches.set(ctx, map)
  }
  const now = Date.now()
  const hit = map.get(key)
  if (hit && now - hit.at < ttlMs) return hit.value as Promise<T>
  // Expired entries for raffles nobody asks about again are dropped as the map grows
  if (map.size > 500) for (const [k, e] of map) if (now - e.at >= ttlMs) map.delete(k)
  const value = build()
  map.set(key, { at: now, value })
  value.catch(() => {
    // The caller gets the rejection; only the cache entry is forgotten here, so the next request tries again
    if (map.get(key)?.value === value) map.delete(key)
  })
  return value
}

/** Tests: forget every cached answer of this context */
export function clearPublicCache(ctx: AppContext): void {
  caches.delete(ctx)
}

export function publicConfig(ctx: AppContext): Promise<PublicConfig> {
  return cached(ctx, 'config', CONFIG_CACHE_MS, async () => {
    const [phone, email, paystack] = await Promise.all([channelWorks(ctx, 'sms'), channelWorks(ctx, 'email'), getPaystack(ctx)])
    return {
      signup: { phone, email },
      // Paystack must be usable in this environment and the app must have an address for the return page (spec 8.2.3)
      topup: { enabled: paystack !== null && Boolean(ctx.config.PUBLIC_APP_URL) },
      env: ctx.config.NODE_ENV,
      botUsername: ctx.config.BOT_TOKEN ? ctx.config.BOT_USERNAME : null,
    }
  })
}

/** The card data with nothing that names a player who has not won */
function toPublic(raffle: Raffle): PublicRaffle {
  const { entrants, ...card } = raffle
  void entrants
  return card
}

/** No player holds an entry under this id, so listForPlayer returns exactly the shared public list (and uses its cache) */
const NOBODY = '00000000-0000-0000-0000-000000000000'

export function publicRaffles(ctx: AppContext): Promise<PublicRaffle[]> {
  return cached(ctx, 'raffles', RAFFLES_CACHE_MS, async () => (await listForPlayer(ctx.db, NOBODY, ctx.now(), ctx.cache)).map(toPublic))
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function publicRaffle(ctx: AppContext, id: string): Promise<PublicRaffle> {
  if (!UUID_RE.test(id)) return Promise.reject(new HttpError('NOT_FOUND', 'That raffle no longer exists.'))
  return cached(ctx, `raffle:${id.toLowerCase()}`, RAFFLES_CACHE_MS, async () => toPublic(await getForPlayer(ctx.db, id)))
}

/* Unsubscribe (spec 8.3.2) ---------------------------------------------------------- */

/** The signed token for a player's unsubscribe link: HMAC with JWT_SECRET, naming the player only */
export function unsubscribeToken(ctx: Pick<AppContext, 'config'>, userId: string): string {
  return signToken(ctx.config.JWT_SECRET, UNSUBSCRIBE_PURPOSE, userId)
}

/** The one-click link a marketing email carries, or null while the app has no public address */
export function unsubscribeLink(ctx: Pick<AppContext, 'config'>, userId: string): string | null {
  if (!ctx.config.PUBLIC_APP_URL) return null
  const url = new URL('/api/v1/public/unsubscribe', ctx.config.PUBLIC_APP_URL)
  url.searchParams.set('u', unsubscribeToken(ctx, userId))
  return url.toString()
}

/** Turns contact_email off for the player the token names; false when the token is not one of ours */
export async function unsubscribe(ctx: AppContext, token: string): Promise<boolean> {
  const userId = verifyToken(ctx.config.JWT_SECRET, UNSUBSCRIBE_PURPOSE, token)
  if (!userId || !UUID_RE.test(userId)) return false
  await ctx.db.update(users).set({ contactEmail: false, updatedAt: sql`now()` }).where(eq(users.id, userId))
  return true
}

/** The plain page the unsubscribe link shows (no script, no outside resource) */
export function unsubscribePage(ok: boolean): string {
  const title = ok ? 'You are unsubscribed' : 'This link does not work'
  const body = ok
    ? 'You will not get Raffle Win news by email any more. Messages about your own account, like a win or a payment, still come. You can turn news back on in Profile.'
    : 'This unsubscribe link is not valid. Open Raffle Win and turn off email news in Profile instead.'
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body style="font-family:Arial,Helvetica,sans-serif;background:#140c33;color:#fff;margin:0;padding:48px 24px"><main style="max-width:520px;margin:0 auto"><h1 style="font-size:24px">${title}</h1><p style="font-size:16px;line-height:1.5">${body}</p></main></body></html>`
}
