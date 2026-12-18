/**
 * Background loops inside the API process (no separate service to deploy):
 *
 *   sender     every 1.5 s  the outbox -> Telegram (notify.sendPendingOnce)
 *   scheduler  every 60 s   broadcast fan-out, then reminders and come-back
 *                           offers (engagement.runEngagementOnce)
 *   draws      every 5 s    seeds for open raffles, reminders 1 h / 30 min / 5 min
 *                           before a draw (draw-reminders.ts), then every raffle past
 *                           its deadline drawn or, under 5 entries, refunded (draw.ts)
 *
 * and the web platform's hook loops (HOOK_LOOPS below), each owned by a
 * package that fills in its pass in its own file; this file does not change:
 *
 *   outbound   every 1.5 s  SMS, email and admin alerts (messaging/outbound-loop.ts)
 *   reconcile  every 60 s   pending Paystack top-ups (topup/loop.ts)
 *
 * PM2 may run several API processes, and every one starts these loops. Each
 * tick first takes a Postgres advisory lock (held by a transaction for the
 * length of the tick); a process that cannot get it skips that tick, so two
 * processes never work the same loop at once. A failed tick is logged and the
 * loop carries on. Tests never start the loops: they call the *Once functions.
 */
import { sql } from 'drizzle-orm'
import type { AppContext } from '../context'
import { LOCK_KEYS } from '../lib/locks'
import { ensureSeedCommitments, runDrawsOnce } from './draw'
import { runDrawRemindersOnce } from './draw-reminders'
import { runEngagementOnce } from './engagement'
import { sendOutboundOnce } from './messaging/outbound-loop'
import { fanOutOnce, sendPendingOnce } from './notify'
import { reconcileOnce } from './topup/loop'

/** Advisory lock keys, one per loop (every key in the codebase: lib/locks.ts) */
const SENDER_LOCK_KEY = LOCK_KEYS.outboxSender
const SCHEDULER_LOCK_KEY = LOCK_KEYS.scheduler
const DRAWS_LOCK_KEY = LOCK_KEYS.draws

const SENDER_INTERVAL_MS = 1_500
const SCHEDULER_INTERVAL_MS = 60_000
/** Short, so the winners reach every open app within seconds of the deadline */
const DRAWS_INTERVAL_MS = 5_000

/**
 * Runs `work` only if this process gets the lock. The lock lives as long as
 * the surrounding transaction, which holds one pooled connection while the
 * work itself runs on others (its own queries and transactions).
 */
async function withLoopLock(ctx: AppContext, key: number, work: () => Promise<void>): Promise<boolean> {
  return ctx.db.transaction(async (tx) => {
    const result = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(${key}) as locked`)
    if (!result.rows[0]?.locked) return false
    await work()
    return true
  })
}

interface Loop {
  stop(): Promise<void>
}

/**
 * A loop a package fills in without touching this file: `tick` lives in the
 * package's own module, runs under its own advisory lock, and returns how
 * many items each outcome had. A pass with any count above zero is logged;
 * a thrown error is logged and the next pass runs as usual. Tests call the
 * tick functions directly and never start the loops.
 */
export interface HookLoop {
  name: string
  lockKey: number
  intervalMs: number
  tick: (ctx: AppContext) => Promise<Record<string, number>>
}

export const HOOK_LOOPS: readonly HookLoop[] = [
  // Messaging package: outbound_messages, sms and email outbox rows, admin alert deliveries
  { name: 'outbound', lockKey: LOCK_KEYS.outboundSender, intervalMs: 1_500, tick: sendOutboundOnce },
  // Payments package: verify and settle pending top-ups, abandon stale ones
  { name: 'reconcile', lockKey: LOCK_KEYS.paymentReconcile, intervalMs: 60_000, tick: reconcileOnce },
]

function startLoop(ctx: AppContext, name: string, key: number, intervalMs: number, tick: () => Promise<void>): Loop {
  let stopped = false
  let timer: NodeJS.Timeout | null = null
  let running: Promise<void> | null = null

  const run = async () => {
    try {
      await withLoopLock(ctx, key, tick)
    } catch (error) {
      ctx.log.error({ err: error, worker: name }, 'worker tick failed')
    }
  }
  const schedule = () => {
    if (stopped) return
    timer = setTimeout(() => {
      running = run().finally(() => {
        running = null
        schedule()
      })
    }, intervalMs)
    // The HTTP server keeps the process alive; a worker alone never should
    timer.unref()
  }
  schedule()

  return {
    async stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      // Let a tick in flight finish, so no claimed message is left half-recorded
      if (running) await running
    },
  }
}

/** Starts the sender, the scheduler, the draws and the hook loops. Returns a function that stops them (await it before closing the pool). */
export function startWorkers(ctx: AppContext): () => Promise<void> {
  const sender = startLoop(ctx, 'sender', SENDER_LOCK_KEY, SENDER_INTERVAL_MS, async () => {
    const counts = await sendPendingOnce(ctx)
    if (counts.sent || counts.failed || counts.retried || counts.skipped) ctx.log.info({ worker: 'sender', ...counts }, 'outbox pass')
  })

  const scheduler = startLoop(ctx, 'scheduler', SCHEDULER_LOCK_KEY, SCHEDULER_INTERVAL_MS, async () => {
    // Each step on its own: a broken fan-out must not stop reminders, nor the other way round
    try {
      const fan = await fanOutOnce(ctx)
      if (fan.queued || fan.finished) ctx.log.info({ worker: 'scheduler', ...fan }, 'broadcast fan-out')
    } catch (error) {
      ctx.log.error({ err: error, worker: 'scheduler', step: 'fanOut' }, 'broadcast fan-out failed')
    }
    try {
      await runEngagementOnce(ctx)
    } catch (error) {
      ctx.log.error({ err: error, worker: 'scheduler', step: 'engagement' }, 'engagement pass failed')
    }
  })

  const draws = startLoop(ctx, 'draws', DRAWS_LOCK_KEY, DRAWS_INTERVAL_MS, async () => {
    const seeded = await ensureSeedCommitments(ctx)
    if (seeded) ctx.log.info({ worker: 'draws', seeded }, 'draw seeds committed for open raffles')
    // A failed reminder pass is logged and must not hold up a draw
    try {
      const reminded = await runDrawRemindersOnce(ctx)
      if (reminded.raffles) ctx.log.info({ worker: 'draws', ...reminded }, 'draw reminders queued')
    } catch (error) {
      ctx.log.error({ err: error, worker: 'draws', step: 'reminders' }, 'draw reminders failed')
    }
    const pass = await runDrawsOnce(ctx)
    if (pass.drawn || pass.cancelled || pass.failed) ctx.log.info({ worker: 'draws', ...pass }, 'draw pass')
  })

  const hooks = HOOK_LOOPS.map((hook) =>
    startLoop(ctx, hook.name, hook.lockKey, hook.intervalMs, async () => {
      const counts = await hook.tick(ctx)
      if (Object.values(counts).some((n) => n > 0)) ctx.log.info({ worker: hook.name, ...counts }, `${hook.name} pass`)
    }),
  )

  ctx.log.info(`workers started (outbox sender, scheduler, draws, ${HOOK_LOOPS.map((h) => h.name).join(', ')})`)
  return async () => {
    await Promise.all([sender.stop(), scheduler.stop(), draws.stop(), ...hooks.map((h) => h.stop())])
    ctx.log.info('workers stopped')
  }
}
