/**
 * 8 Dec 2026: an unattended upgrade restarted PostgreSQL, the server ended the
 * API's idle pooled connections (57P01), and the unhandled pool 'error' event
 * killed the process. Here the database ends an idle connection the same way.
 */
import { afterAll, describe, expect, inject, it } from 'vitest'
import { createDb, type PoolErrorInfo } from '../src/db/client'

describe('database pool', () => {
  it('survives the server ending an idle connection, reports it, and reconnects', async () => {
    const seen: PoolErrorInfo[] = []
    const handle = createDb(inject('testDatabaseUrl'), {
      searchPath: inject('testSchema'),
      max: 1,
      onPoolError: (info) => seen.push(info),
    })
    afterAll(() => handle.close())

    const first = await handle.pool.query<{ pid: number }>('select pg_backend_pid() as pid')
    const pid = first.rows[0]!.pid
    expect(handle.pool.idleCount).toBe(1)

    // A second, separate connection ends the pooled one, as a server restart would
    const killer = createDb(inject('testDatabaseUrl'), { max: 1 })
    try {
      const killed = await killer.pool.query<{ ok: boolean }>('select pg_terminate_backend($1) as ok', [pid])
      expect(killed.rows[0]!.ok).toBe(true)
    } finally {
      await killer.close()
    }

    await expect.poll(() => seen.length, { timeout: 5_000 }).toBe(1)
    // 57P01 when the server's goodbye is read first (the 8 Dec log); ECONNRESET when the socket reset wins (Windows)
    expect(['57P01', 'ECONNRESET']).toContain(seen[0]!.code)

    const next = await handle.pool.query<{ pid: number }>('select pg_backend_pid() as pid')
    expect(next.rows[0]!.pid).not.toBe(pid)
  })
})
