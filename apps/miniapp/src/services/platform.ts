/**
 * What the app asks of the device, on the plain web (docs/WEB-APP-SPEC.md 5.1).
 * Replaces the Telegram bridge: vibration, the share sheet, opening links and
 * the clipboard. Each call degrades quietly where the browser lacks the
 * feature, and says which way it went where the caller needs to know.
 */

/** A short vibration where the browser has one (Android Chrome; iOS Safari has none). */
export function haptic(pattern: number | number[]): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(pattern)
  } catch (error) {
    // Some browsers throw when vibration is blocked by a setting; a missing buzz is not worth more than a note
    console.debug('[platform] vibration unavailable', error)
  }
}

/** Opens an outside page in a new tab, without giving it a handle on this one. */
export function openExternal(url: string): void {
  const opened = window.open(url, '_blank', 'noopener,noreferrer')
  // A blocked pop-up (or an installed app with no tabs) still gets there, in this tab
  if (!opened) window.location.assign(url)
}

/** Copies text. Uses the Clipboard API, else a hidden textarea; false when neither worked. */
export async function copy(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch (error) {
    // Refused (no focus, insecure context): try the old way below
    console.warn('[platform] clipboard write refused, trying the fallback', error)
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch (error) {
    console.warn('[platform] copy failed', error)
    return false
  }
}

export interface ShareContent {
  title?: string
  text?: string
  url: string
}

/** shared: the share sheet finished; copied: no share sheet, the link was copied; cancelled; failed: neither worked */
export type ShareOutcome = 'shared' | 'copied' | 'cancelled' | 'failed'

/**
 * The phone's share sheet where there is one (navigator.share), otherwise the
 * link (with the text before it) goes to the clipboard.
 */
export async function share(content: ShareContent): Promise<ShareOutcome> {
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share(content)
      return 'shared'
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return 'cancelled'
      // NotAllowedError and friends: fall through to copying, which still gets the link out
      console.warn('[platform] share sheet failed, copying instead', error)
    }
  }
  const copied = await copy(content.text ? `${content.text} ${content.url}` : content.url)
  return copied ? 'copied' : 'failed'
}

/** True when the app runs from the home screen (installed), not in a browser tab */
export function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean }
  return window.matchMedia?.('(display-mode: standalone)').matches === true || nav.standalone === true
}
