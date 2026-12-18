/**
 * Email through ZeptoMail (owner: messaging package, spec 3.2 and 8.3.4).
 * server.ts puts this sender on ctx.channels.email.
 *
 * The real sender reads getZeptoMail(ctx) from services/integrations.ts on
 * every send (cached for 30 s there, so a token saved in the admin works
 * without a restart), calls POST https://{host}/v1.1/email with a 15 s
 * timeout and no redirects, reports the outcome with recordProviderOutcome,
 * and rejects only with a ProviderError (lib/channels.ts).
 *
 * Until then every send is refused as not configured, which is what callers
 * must already handle for a server with no ZeptoMail token.
 */
import type { AppContext, EmailSender } from '../context'
import { ProviderError } from '../lib/channels'

export function zeptoMailSender(_ctx: AppContext): EmailSender {
  return {
    send: () => Promise.reject(new ProviderError('not_configured', 'Email is not set up on this server.', { provider: 'zeptomail' })),
  }
}
