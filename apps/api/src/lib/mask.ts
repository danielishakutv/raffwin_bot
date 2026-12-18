/**
 * Masking for what is stored or logged about a message (spec 8.1.16): an
 * outbound_messages row keeps the body for support, but never a usable secret.
 *   - every 6-digit run (a one-time code) becomes ••••••
 *   - a claim or reset link keeps its path and loses its token (#t=..., ?t=..., ?token=...)
 * Destinations are masked with maskPhone / maskEmail from @raffwin/shared.
 */
export { maskEmail, maskIdentifier, maskPhone } from '@raffwin/shared'

const CODE_RE = /(?<!\d)\d{6}(?!\d)/g
const TOKEN_RE = /([#?&](?:t|token)=)[A-Za-z0-9_\-.~%]+/g

export function maskForRecord(text: string): string {
  return text.replace(CODE_RE, '••••••').replace(TOKEN_RE, '$1••••')
}
