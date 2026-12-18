/* ----------------------------------------------------------------------------
 * Text messages: how many pages a text takes, and so what it costs (spec 3.2).
 *
 * A text made only of GSM-7 characters fits 160 to a page, or 153 per page
 * once it needs more than one. A single character outside that alphabet (the
 * naira sign, a curly quote, any emoji) switches the whole message to UCS-2:
 * 70 to a page, 67 per page beyond the first. Each page is one unit per
 * recipient. No zod here: the composer counts as the admin types.
 * -------------------------------------------------------------------------- */

/** GSM 03.38 basic alphabet: one septet each */
const GSM_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
)
/** GSM 03.38 extension table: an escape plus the character, so two septets each */
const GSM_EXTENDED = new Set('\f^{}\\[~]|€')

/** A broadcast text is cut off at three pages */
export const SMS_MAX_PAGES = 3
/** 3 pages of GSM-7: the longest text the announcement form accepts */
export const SMS_MAX_CHARS = 459

export interface SmsInfo {
  /** gsm7: the cheap alphabet; ucs2: something in the text is outside it */
  encoding: 'gsm7' | 'ucs2'
  /** Length as the network counts it: septets for gsm7 (extension characters count twice), UTF-16 units for ucs2 */
  length: number
  /** Characters one page holds at this length (160 or 153, 70 or 67) */
  perPage: number
  /** 0 for an empty text */
  pages: number
  /** The first character that forced ucs2, to show the admin what to change; null for gsm7 */
  nonGsm: string | null
}

export function smsInfo(text: string): SmsInfo {
  let septets = 0
  let nonGsm: string | null = null
  for (const ch of text) {
    if (GSM_BASIC.has(ch)) septets += 1
    else if (GSM_EXTENDED.has(ch)) septets += 2
    else {
      nonGsm = ch
      break
    }
  }
  if (nonGsm === null) {
    const perPage = septets <= 160 ? 160 : 153
    return { encoding: 'gsm7', length: septets, perPage, pages: septets === 0 ? 0 : Math.ceil(septets / perPage), nonGsm }
  }
  // UCS-2 counts UTF-16 code units: an emoji is two
  const units = text.length
  const perPage = units <= 70 ? 70 : 67
  return { encoding: 'ucs2', length: units, perPage, pages: Math.ceil(units / perPage), nonGsm }
}

/** Units a send costs: pages times recipients */
export function smsUnits(text: string, recipients = 1): number {
  return smsInfo(text).pages * Math.max(0, Math.floor(recipients))
}

const GSM_REPLACEMENTS: Record<string, string> = {
  '\u20a6': 'N', // naira sign
  '\u2018': "'", // curly single quotes
  '\u2019': "'",
  '\u201c': '"', // curly double quotes
  '\u201d': '"',
  '\u2013': '-', // long dashes
  '\u2014': '-',
  '\u2026': '...',
  '\u2022': '*',
  '\u00a0': ' ',
  '\t': ' ',
}

/**
 * Swaps the characters that most often push a text into UCS-2 by accident
 * (the naira sign, curly quotes, long dashes) for plain ones, so a message
 * about a naira amount costs one page and not three. Anything else is left alone:
 * smsInfo then reports what is still outside the alphabet.
 */
export function gsmSafe(text: string): string {
  let out = ''
  for (const ch of text) out += GSM_REPLACEMENTS[ch] ?? ch
  return out
}
