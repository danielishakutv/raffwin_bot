/**
 * Where a raffle photo is loaded from. Kept apart from services/media.ts (the
 * photo shrinking for admins, which pulls in the upload schema and with it
 * zod), so the landing page and the raffle cards can show photos without
 * carrying any of that.
 */
import { env } from './env'

/** Turns a stored imageUrl (a /v1/media/<id> path on the API, or a full URL) into something an <img> can load. */
export function imageSrc(url: string | null | undefined): string | null {
  if (!url) return null
  return url.startsWith('/') ? `${env.apiUrl}${url}` : url
}
