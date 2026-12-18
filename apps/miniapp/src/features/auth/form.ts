/**
 * Form helpers shared by the sign-in, sign-up, reset and claim screens (no
 * components here, so the screens keep fast refresh during development).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { validatePassword, type PublicConfig } from '@raffwin/shared'
import { getPublicConfig } from '@/api/public'
import { safeNext } from '@/app/navigation'
import { useAppStore } from '@/store/useAppStore'

/**
 * One request at a time per form: `busy` drives the button's spinner, and the
 * ref stops a second press (or Enter pressed twice) before React has
 * re-rendered the disabled button.
 */
export function useBusy() {
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const run = useCallback(async (task: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    try {
      await task()
    } finally {
      running.current = false
      setBusy(false)
    }
  }, [])
  return { busy, run }
}

export interface Strength {
  /** 0 not allowed yet, 1 allowed but easy to guess, 2 fair, 3 strong */
  level: 0 | 1 | 2 | 3
  text: string
  /** The rule it still breaks, if any */
  problem: boolean
}

/**
 * A hint, not a gate: the only hard rule is the shared one (validatePassword,
 * the same the server applies). Length counts most, because a long phrase is
 * both easy to remember and hard to guess.
 */
export function passwordStrength(password: string, identifier?: string): Strength {
  const problem = validatePassword(password, identifier)
  if (problem) return { level: 0, text: problem, problem: true }
  const p = password.trim()
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(p)).length
  if (p.length >= 14 || (p.length >= 11 && kinds >= 3)) return { level: 3, text: 'Strong password', problem: false }
  if (p.length >= 10 || kinds >= 3) return { level: 2, text: 'Good. A few more characters make it stronger.', problem: false }
  return { level: 1, text: 'Allowed, but easy to guess. Try a longer one.', problem: false }
}

/* Which channels work ----------------------------------------------------------- */

/** The server caches the answer for 30 s; asking again after a minute picks up a provider saved meanwhile */
const CONFIG_KEEP_MS = 60_000
let config: { at: number; value: Promise<PublicConfig | null> } | null = null

/**
 * GET /v1/public/config, shared by every screen that asks. When it cannot be
 * read the answer is null and the screens offer both channels: the start
 * route then says NOT_READY for one that is down, and the form switches.
 */
export function loadPublicConfig(): Promise<PublicConfig | null> {
  if (!config || Date.now() - config.at > CONFIG_KEEP_MS) {
    const value = getPublicConfig().catch((error: unknown) => {
      console.warn('[auth] could not read which sign-up channels work; offering both', error)
      config = null
      return null
    })
    config = { at: Date.now(), value }
  }
  return config.value
}

/** The public config once it has loaded (null until then, or when it could not be read) */
export function usePublicConfig(): PublicConfig | null {
  const [value, setValue] = useState<PublicConfig | null>(null)
  useEffect(() => {
    let live = true
    void loadPublicConfig().then((c) => {
      if (live) setValue(c)
    })
    return () => {
      live = false
    }
  }, [])
  return value
}

/* After a session opened ---------------------------------------------------------- */

/**
 * The last step of every route that opens a session (sign-in, sign-up,
 * reset, claim): load the player's data, then go to the page they wanted
 * (?next=, or an explicit path) or home. Only same-site paths are followed.
 */
export function useFinishSignIn() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  return useCallback(
    async (next?: string | null) => {
      await useAppStore.getState().afterSignIn()
      navigate(safeNext(next ?? params.get('next')) ?? '/', { replace: true })
    },
    [navigate, params],
  )
}
