/**
 * Which environment this admin is: LIVE or TEST, with the host it is served
 * from, so an admin with both open never mixes them up. (It used to name the
 * bot; the admin no longer depends on one.)
 */
import { env } from '@/services/env'

export function envLabel(): string {
  const host = typeof window === 'undefined' ? '' : window.location.host
  return `${env.isProduction ? 'LIVE' : 'TEST'}${host ? ` · ${host}` : ''}`
}
