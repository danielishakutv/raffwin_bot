/**
 * The top-up reconcile pass (owner: payments package, spec 2 and 8.2.7):
 * verify orders that have been pending for over 60 s with Paystack (at most
 * 20 a pass, oldest check first), settle the paid ones through the one settle
 * function, and mark orders abandoned after 24 h without payment.
 *
 * services/worker.ts runs reconcileOnce every 60 s under the advisory lock
 * LOCK_KEYS.paymentReconcile, so only one process works it at a time; tests
 * call it directly. Return how many orders each outcome had: the worker logs
 * the pass when any count is above zero. A thrown error is logged by the
 * worker and the next pass runs as usual.
 *
 * A no-op until the payments package fills it in.
 */
import type { AppContext } from '../../context'

export type ReconcileCounts = Record<string, number>

export async function reconcileOnce(_ctx: AppContext): Promise<ReconcileCounts> {
  return {}
}
