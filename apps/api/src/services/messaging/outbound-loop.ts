/**
 * The sender for everything that does not go through the bot's outbox
 * (owner: messaging package, spec 3.1, 3.3 and 3.7): due outbound_messages
 * rows (codes, admin alerts, tests) and the player outbox rows of channel
 * sms and email, each channel at its own pace with its own error handling.
 * Admin alert deliveries (queueAlertDeliveries in services/admin-alerts.ts)
 * belong in this pass too, before the sends, so an alert raised in one pass
 * goes out in the next.
 *
 * services/worker.ts runs sendOutboundOnce every 1.5 s under the advisory
 * lock LOCK_KEYS.outboundSender, so only one process sends at a time; tests
 * call it directly. Return how many rows each outcome had: the worker logs
 * the pass when any count is above zero. A thrown error is logged by the
 * worker and the next pass runs as usual.
 *
 * A no-op until the messaging package fills it in.
 */
import type { AppContext } from '../../context'

export type OutboundCounts = Record<string, number>

export async function sendOutboundOnce(_ctx: AppContext): Promise<OutboundCounts> {
  return {}
}
