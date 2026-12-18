/**
 * Routes that need no sign-in (docs/WEB-APP-SPEC.md 1.4 and 5.1): what the
 * signed-out screens need to know, and the open raffles for the landing page
 * and the public /raffles pages (card data only, nothing personal).
 */
import type { PublicConfig, PublicRaffle } from '@raffwin/shared'
import { publicCall } from './session'

/** GET /v1/public/config (cached 30 s by the server): which sign-up channels work, top-up on or off */
export function getPublicConfig(): Promise<PublicConfig> {
  return publicCall<PublicConfig>('GET', '/v1/public/config')
}

/** GET /v1/public/raffles: the open raffles */
export function getPublicRaffles(): Promise<PublicRaffle[]> {
  return publicCall<PublicRaffle[]>('GET', '/v1/public/raffles')
}

/** GET /v1/public/raffles/:id */
export function getPublicRaffle(id: string): Promise<PublicRaffle> {
  return publicCall<PublicRaffle>('GET', `/v1/public/raffles/${encodeURIComponent(id)}`)
}
