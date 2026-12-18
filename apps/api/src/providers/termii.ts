/**
 * Text messages through Termii (owner: messaging package, spec 3.2 and
 * 8.3.4). server.ts puts this sender on ctx.channels.sms.
 *
 * The real sender reads getTermii(ctx) from services/integrations.ts on every
 * send (it is cached for 30 s there, so a key saved in the admin works
 * without a restart), calls POST {baseUrl}/api/sms/send with a 15 s timeout
 * and no redirects, reports the outcome with recordProviderOutcome, and
 * rejects only with a ProviderError (lib/channels.ts).
 *
 * Until then every send is refused as not configured, which is what callers
 * must already handle for a server with no Termii key.
 */
import type { AppContext, SmsSender } from '../context'
import { ProviderError } from '../lib/channels'

export function termiiSender(_ctx: AppContext): SmsSender {
  return {
    send: () => Promise.reject(new ProviderError('not_configured', 'Text messages are not set up on this server.', { provider: 'termii' })),
  }
}
