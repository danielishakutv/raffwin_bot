/**
 * The one way the messaging providers call out (spec 3.1 and 8.3.4): plain
 * fetch, a 15 s timeout, redirects never followed (a key must never be sent
 * on to an address we did not choose), and every failure turned into a
 * ProviderError whose message is safe to log and store: no URL, no header,
 * no request body, no key.
 */
import { ProviderError, type ProviderName } from '../../lib/channels'

export const PROVIDER_TIMEOUT_MS = 15_000

export interface ProviderResponse {
  status: number
  /** Parsed JSON, or null when the answer was empty or not JSON */
  body: unknown
  /** Retry-After in ms, when the provider sent one */
  retryAfterMs: number | null
}

function retryAfter(header: string | null): number | null {
  if (!header) return null
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 3600) * 1000
  const at = Date.parse(header)
  return Number.isNaN(at) ? null : Math.max(0, Math.min(at - Date.now(), 3_600_000))
}

/**
 * Calls the provider and returns its answer whatever the status (the caller
 * classifies 4xx and 5xx with what it knows of that provider). Rejects only
 * for no answer at all (timeout, network: 'unreachable') and for a redirect
 * ('rejected': the address is wrong, and following it could leak the key).
 */
export async function providerFetch(
  provider: ProviderName,
  url: string,
  init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: unknown },
  timeoutMs = PROVIDER_TIMEOUT_MS,
): Promise<ProviderResponse> {
  let res: Response
  try {
    res = await fetch(url, {
      method: init.method,
      headers: { accept: 'application/json', ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    // Only the error's name: undici's messages can carry the address
    const name = error instanceof Error ? error.name : typeof error
    const timedOut = name === 'TimeoutError' || name === 'AbortError'
    throw new ProviderError('unreachable', timedOut ? `No answer within ${Math.round(timeoutMs / 1000)} seconds.` : `Could not connect (${name}).`, { provider })
  }
  if (res.status >= 300 && res.status < 400) {
    // Drain the body so the connection is released; its content is not needed
    await res.arrayBuffer().catch((error: unknown) => error)
    throw new ProviderError('rejected', `The provider answered with a redirect (${res.status}), which is not followed. Check the saved address.`, {
      provider,
      status: res.status,
    })
  }
  const raw = await res.text().catch((error: unknown) => {
    // A body cut off mid-way: treated as no answer, so the send is retried
    throw new ProviderError('unreachable', `The answer could not be read (${error instanceof Error ? error.name : 'unknown'}).`, { provider, status: res.status })
  })
  let body: unknown = null
  if (raw) {
    try {
      body = JSON.parse(raw)
    } catch (error) {
      // Not JSON (an HTML error page from a proxy): the status alone decides; keep nothing of the page
      if (!(error instanceof SyntaxError)) throw error
      body = null
    }
  }
  return { status: res.status, body, retryAfterMs: retryAfter(res.headers.get('retry-after')) }
}

/** A short, safe excerpt of a provider's own error sentence (never echoes anything we sent) */
export function providerMessage(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const clean = value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  return clean ? clean.slice(0, 200) : fallback
}

/** The kind of a failure the provider answered with, for the statuses every provider shares */
export function kindForStatus(status: number): 'rejected' | 'rate_limited' | 'unreachable' | null {
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'unreachable'
  if (status === 401 || status === 403) return 'rejected'
  return null
}
