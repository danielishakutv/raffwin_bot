/**
 * Hash-chained audit log. Appends are serialised with a transaction-scoped
 * advisory lock, so seq is gapless and every row's prev_hash is the hash of
 * the row before it. verifyChain() recomputes the whole chain.
 *
 * The lock waits (it must: no row may be skipped), and a waiting transaction
 * holds a pooled connection. That is safe because the holder only ever works
 * through its own transaction (checked 18 Dec 2026 across every caller), so
 * it always finishes. What is not safe is many waiters at once: rows written
 * on their own after a request (appendAuditAlone) go one at a time per process.
 */
import { asc, desc, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import type { Db } from '../db/client'
import { auditLog } from '../db/schema'
import { LOCK_KEYS } from '../lib/locks'
import type { Tx } from '../services/ledger'

const GENESIS = '0'.repeat(64)
/** The audit-log lock in pg_advisory_xact_lock (lib/locks.ts) */
const AUDIT_LOCK_KEY = LOCK_KEYS.audit

export interface AuditInput {
  adminId: string | null
  action: string
  targetType?: string
  targetId?: string
  before?: unknown
  after?: unknown
  ipHash?: string | null
}

/** Stable JSON: keys sorted at every level, so the hash does not depend on key order. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(',')}}`
}

function rowHash(r: {
  seq: number
  adminId: string | null
  action: string
  targetType: string | null
  targetId: string | null
  before: unknown
  after: unknown
  ipHash: string | null
  createdAt: Date
  prevHash: string
}): string {
  const body = canonical({
    seq: r.seq,
    adminId: r.adminId,
    action: r.action,
    targetType: r.targetType,
    targetId: r.targetId,
    before: r.before ?? null,
    after: r.after ?? null,
    ipHash: r.ipHash,
    createdAt: r.createdAt.toISOString(),
    prevHash: r.prevHash,
  })
  return createHash('sha256').update(body).digest('hex')
}

export async function appendAudit(tx: Tx, input: AuditInput): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${AUDIT_LOCK_KEY})`)
  const [last] = await tx.select({ seq: auditLog.seq, hash: auditLog.hash }).from(auditLog).orderBy(desc(auditLog.seq)).limit(1)
  // A JSON round trip makes what is hashed exactly what jsonb stores and returns
  const row = {
    seq: (last?.seq ?? 0) + 1,
    adminId: input.adminId,
    action: input.action,
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    before: input.before === undefined ? null : JSON.parse(JSON.stringify(input.before)),
    after: input.after === undefined ? null : JSON.parse(JSON.stringify(input.after)),
    ipHash: input.ipHash ?? null,
    // Millisecond precision: the stored timestamptz must round-trip to the hashed value
    createdAt: new Date(Math.floor(Date.now())),
    prevHash: last?.hash ?? GENESIS,
  }
  await tx.insert(auditLog).values({ ...row, hash: rowHash(row) })
}

/** Standalone appends of this process, per database handle: the last one queued, settled either way */
const standaloneTail = new WeakMap<Db, Promise<'written' | 'failed'>>()
const standaloneWaiting = new WeakMap<Db, number>()
/** Standalone appends one process keeps waiting before it refuses more (the caller logs the refusal) */
export const STANDALONE_AUDIT_QUEUE_MAX = 5_000

/**
 * One audit row in a transaction of its own, for rows written after the work
 * they describe: every admin request (auditEveryRequest, which also records
 * requests that were never signed in), admin sign-in failures, Telegram
 * sign-ins. In each process these go one at a time, so at most one of them
 * holds a pooled connection waiting on the audit lock. Before 18 Dec 2026 each
 * waited on its own connection: a burst of unauthenticated admin requests
 * while a long holder ran (the lock lasts until the holder commits, and a draw
 * still queues its broadcast and winner messages after its row) took every
 * connection in the pool. Rejects as
 * appendAudit would; callers log it, an audit failure never hides the outcome.
 */
export function appendAuditAlone(db: Db, input: AuditInput): Promise<void> {
  const waiting = standaloneWaiting.get(db) ?? 0
  if (waiting >= STANDALONE_AUDIT_QUEUE_MAX) {
    return Promise.reject(new Error(`audit row not written: ${waiting} standalone audit rows are already waiting in this process`))
  }
  standaloneWaiting.set(db, waiting + 1)
  const write = async () => {
    try {
      await db.transaction((tx) => appendAudit(tx, input))
    } finally {
      standaloneWaiting.set(db, (standaloneWaiting.get(db) ?? 1) - 1)
    }
  }
  const mine = (standaloneTail.get(db) ?? Promise.resolve('written')).then(write)
  // The next row waits for this one whatever its outcome; this row's caller gets the outcome from `mine`
  standaloneTail.set(
    db,
    mine.then(
      () => 'written' as const,
      () => 'failed' as const,
    ),
  )
  return mine
}

export interface ChainCheck {
  ok: boolean
  rows: number
  /** First seq whose hash or link does not match, if any */
  brokenAt: number | null
}

export async function verifyChain(db: Db): Promise<ChainCheck> {
  const rows = await db.select().from(auditLog).orderBy(asc(auditLog.seq))
  let prev = GENESIS
  let expectedSeq = 1
  for (const r of rows) {
    if (r.seq !== expectedSeq || r.prevHash !== prev || rowHash(r) !== r.hash) {
      return { ok: false, rows: rows.length, brokenAt: r.seq }
    }
    prev = r.hash
    expectedSeq += 1
  }
  return { ok: true, rows: rows.length, brokenAt: null }
}
