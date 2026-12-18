/**
 * The two answers of "Send" on the announcement form, worked out apart from
 * the screen so they can be tested:
 *  - what a test send really did, channel by channel (the server sends a test
 *    at once and reports each channel; a failed SMS or email must not read as
 *    "queued");
 *  - after a send whose answer was lost (timeout, proxy error), whether the
 *    announcement was created anyway, so pressing Send again does not send
 *    every SMS and email twice.
 */
import type { AdminBroadcast } from '@raffwin/shared/admin-types'
import { CHANNEL_LABELS, type BroadcastChannel } from '@raffwin/shared/messaging'

export interface TestOutcome {
  tone: 'success' | 'error' | 'info'
  /** One line per ticked channel, then the server's own sentences (the provider's reason on a failure) */
  lines: string[]
}

/** The server's test label, which starts audienceLabel ("Test: only to you. <what happened>") */
const TEST_PREFIX = /^Test: only to you\.\s*/

export function testOutcome(b: AdminBroadcast, channels: readonly BroadcastChannel[]): TestOutcome {
  let failed = false
  let skipped = false
  const lines = channels.map((c) => {
    const counts = b.byChannel?.[c]
    if (!counts) {
      skipped = true
      return `${CHANNEL_LABELS[c]}: no answer for this channel`
    }
    if (counts.failed > 0) {
      failed = true
      return `${CHANNEL_LABELS[c]}: failed`
    }
    if (counts.sent > 0) return `${CHANNEL_LABELS[c]}: sent`
    skipped = true
    return `${CHANNEL_LABELS[c]}: not sent`
  })
  const said = b.audienceLabel.replace(TEST_PREFIX, '').trim()
  if (said) lines.push(said)
  return { tone: failed ? 'error' : skipped ? 'info' : 'success', lines }
}

/** How far back a lost-answer send is looked for; creation is one quick transaction, so minutes are plenty */
const LOST_SEND_WINDOW_MS = 15 * 60_000

/**
 * The announcement this admin just tried to send, if the server created it
 * although the answer never arrived: same text, title and channels, by the
 * same admin, created since a little before the press. Null when none.
 */
export function findLostSend(
  history: readonly AdminBroadcast[],
  sent: { title: string; text: string; channels: readonly BroadcastChannel[] },
  me: string | null,
  pressedAt: number,
): AdminBroadcast | null {
  const sameChannels = (a: readonly string[]) => a.length === sent.channels.length && sent.channels.every((c) => a.includes(c))
  return (
    history.find(
      (b) =>
        b.kind === 'announcement' &&
        b.text.trim() === sent.text.trim() &&
        b.title.trim() === sent.title.trim() &&
        sameChannels(b.channels) &&
        (me === null || b.createdBy === me) &&
        Date.parse(b.createdAt) >= pressedAt - LOST_SEND_WINDOW_MS,
    ) ?? null
  )
}
