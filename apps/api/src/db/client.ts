import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import * as schema from './schema'

export type Db = NodePgDatabase<typeof schema>

export interface DbHandle {
  db: Db
  pool: pg.Pool
  close(): Promise<void>
}

/** What an idle connection's error is reported with: the Postgres code (57P01 = server shut it down) and message. */
export interface PoolErrorInfo {
  code: string | undefined
  message: string
}

export type PoolErrorHandler = (info: PoolErrorInfo, error: Error) => void

/**
 * An idle pooled connection can be ended from the server side: a PostgreSQL
 * restart (unattended-upgrades did this on 8 Dec 2026), an admin terminating
 * backends, or a dropped TCP link. pg emits that as an 'error' event on the
 * pool, and an EventEmitter 'error' with no listener kills the process. The
 * pool has already discarded the broken client; the next query opens a fresh
 * connection, so the right response is to record it and carry on.
 */
export function describePoolError(error: Error): PoolErrorInfo {
  const code = (error as { code?: unknown }).code
  return { code: typeof code === 'string' ? code : undefined, message: error.message }
}

const defaultPoolErrorHandler: PoolErrorHandler = (info) => {
  console.error(`[db] idle connection lost (code ${info.code ?? 'none'}): ${info.message}; the pool will reconnect`)
}

/**
 * `searchPath` puts every table in one schema; tests use it to get a fresh,
 * empty schema per run without touching anything else in the database.
 * `onPoolError` receives errors from idle connections (see describePoolError).
 */
export function createDb(
  url: string,
  options: { searchPath?: string; max?: number; onPoolError?: PoolErrorHandler } = {},
): DbHandle {
  const pool = new pg.Pool({
    connectionString: url,
    max: options.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ...(options.searchPath ? { options: `-c search_path=${options.searchPath}` } : {}),
  })
  const onPoolError = options.onPoolError ?? defaultPoolErrorHandler
  pool.on('error', (error) => onPoolError(describePoolError(error), error))
  return { db: drizzle(pool, { schema }), pool, close: () => pool.end() }
}

/** Postgres SQLSTATE 23505 on a named unique index, for turning races into API errors. */
export function uniqueViolation(error: unknown): string | null {
  const e = (error as { cause?: unknown })?.cause ?? error
  const code = (e as { code?: string })?.code
  if (code !== '23505') return null
  return (e as { constraint?: string }).constraint ?? 'unknown'
}

/**
 * Postgres SQLSTATE 55P03: a row lock taken with NOWAIT (or a lock_timeout)
 * found the row held by another transaction. Used where a waiter must not sit
 * on a pooled connection (lib/locks.ts, the pool rule).
 */
export function lockNotAvailable(error: unknown): boolean {
  const e = (error as { cause?: unknown })?.cause ?? error
  return (e as { code?: string })?.code === '55P03'
}
