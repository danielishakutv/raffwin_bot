/**
 * Migration 0029 (top-up references RAFF-<32 upper-case hex>) on a database
 * at 0028: a schema of its own is migrated to 0028, with no payment rows or
 * with orders and events in the first form (rw_<32 lower-case hex>), then
 * migrated to the end. Every row survives unchanged, both forms are accepted
 * afterwards, and anything else is still refused.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { describe, expect, inject, it } from 'vitest'
import { MIGRATIONS_DIR } from '../src/db/migrate'

/** A copy of the migrations folder whose journal stops before `idx` */
function migrationsBefore(idx: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'raffwin-migrations-'))
  cpSync(MIGRATIONS_DIR, dir, { recursive: true })
  const journalPath = join(dir, 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] }
  journal.entries = journal.entries.filter((e) => e.idx < idx)
  writeFileSync(journalPath, JSON.stringify(journal, null, 2))
  return dir
}

async function migrateTo(url: string, schema: string, folder: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1, options: `-c search_path=${schema}` })
  try {
    await migrate(drizzle(pool), { migrationsFolder: folder, migrationsSchema: schema })
  } finally {
    await pool.end()
  }
}

const hex = () => randomBytes(16).toString('hex')

/** A fresh schema at 0028; `fill` runs there before the rest of the migrations */
async function at0028ThenLatest(label: string, fill: (client: pg.Client) => Promise<void>, check: (client: pg.Client) => Promise<void>): Promise<void> {
  const url = inject('testDatabaseUrl')
  const schema = `t_m29_${label}_${Date.now()}_${randomBytes(3).toString('hex')}`
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query(`create schema "${schema}"`)
    await migrateTo(url, schema, migrationsBefore(29))
    await client.query(`set search_path to "${schema}"`)
    const before = await client.query<{ def: string }>(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'payment_orders_reference' and conrelid = 'payment_orders'::regclass`)
    expect(before.rows.map((r) => r.def)).toEqual([expect.stringContaining('^rw_[0-9a-f]{32}$')])
    await fill(client)
    await migrateTo(url, schema, MIGRATIONS_DIR)
    await check(client)
  } finally {
    await client.end()
  }
}

/** One player and one price to hang orders on */
async function playerAndRate(client: pg.Client): Promise<{ userId: string; rateId: string }> {
  const tg = 910_000_000 + Math.floor(Math.random() * 1_000_000)
  const u = await client.query<{ id: string }>(
    `insert into users (telegram_id, username, full_name, referral_code, signed_up_at) values ($1, $2, 'Ada', $3, now()) returning id`,
    [tg, `m29_${tg}`, randomBytes(4).toString('hex').toUpperCase()],
  )
  const r = await client.query<{ id: string }>(
    `insert into rate_quotes (hour_start, expires_at, move_micro, naira_per_raff_kobo, base_naira_per_raff_kobo)
     values (date_trunc('hour', now()) - make_interval(hours => $1), date_trunc('hour', now()) - make_interval(hours => $1) + interval '1 hour', 0, 5000, 5000)
     returning id`,
    [1000 + Math.floor(Math.random() * 100_000)],
  )
  return { userId: u.rows[0]!.id, rateId: r.rows[0]!.id }
}

function insertOrder(client: pg.Client, ids: { userId: string; rateId: string }, reference: string, status = 'pending') {
  return client.query<{ id: string }>(
    `insert into payment_orders (user_id, reference, idempotency_key, method, naira_kobo, rate_id, naira_per_raff_kobo, base_raffs, bonus_raffs, status, paystack_email, credit_until)
     values ($1, $2, $3, 'card', 100000, $4, 5000, 20, 0, $5, 'u@pay.app.raffwin.test', now() + interval '2 hours')
     returning id`,
    [ids.userId, reference, randomUUID(), ids.rateId, status],
  )
}

async function refusedConstraint(p: Promise<unknown>): Promise<string | undefined> {
  const error = await p.then(
    () => null,
    (e: unknown) => e as { constraint?: string },
  )
  expect(error, 'expected the database to refuse').not.toBeNull()
  return error!.constraint
}

/** After 0029: both forms are taken, nothing else is */
async function bothFormsOnly(client: pg.Client): Promise<void> {
  const after = await client.query<{ def: string }>(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'payment_orders_reference' and conrelid = 'payment_orders'::regclass`)
  expect(after.rows).toHaveLength(1)
  expect(after.rows[0]!.def).toContain('^RAFF-[0-9A-F]{32}$')
  expect(after.rows[0]!.def).toContain('^rw_[0-9a-f]{32}$')

  const ids = await playerAndRate(client)
  await insertOrder(client, ids, `RAFF-${hex().toUpperCase()}`)
  await insertOrder(client, ids, `rw_${hex()}`)
  const h = hex()
  for (const reference of [`OTHER-${h.toUpperCase()}`, `WAL-${h.toUpperCase()}`, `ip_${h}`, `raff-${h}`, `RAFF-${h}`, `RAFF-${h.toUpperCase().slice(1)}`, `rw_${h.toUpperCase()}`, `rw_${h}0`]) {
    expect(await refusedConstraint(insertOrder(client, ids, reference)), reference).toBe('payment_orders_reference')
  }
}

describe('migration 0029 on a database at 0028', () => {
  it('applies with no payment rows at all', async () => {
    await at0028ThenLatest(
      'empty',
      async (client) => {
        expect((await client.query(`select 1 from payment_orders`)).rowCount).toBe(0)
        expect((await client.query(`select 1 from payment_events`)).rowCount).toBe(0)
      },
      bothFormsOnly,
    )
  })

  it('applies over orders and events in the first form, keeping every row unchanged', async () => {
    const legacy = [`rw_${hex()}`, `rw_${hex()}`]
    let ordersBefore: unknown[] = []
    let eventsBefore: unknown[] = []
    await at0028ThenLatest(
      'legacy',
      async (client) => {
        const ids = await playerAndRate(client)
        const [a] = (await insertOrder(client, ids, legacy[0]!)).rows
        await insertOrder(client, ids, legacy[1]!, 'failed')
        await client.query(
          `insert into payment_events (event, reference, order_id, payload_hash, payload) values ('charge.success', $1, $2, $3, '{"a":1}'), ('charge.success', $4, null, $5, '{"b":2}')`,
          [legacy[0], a!.id, randomBytes(32).toString('hex'), legacy[1], randomBytes(32).toString('hex')],
        )
        ordersBefore = (await client.query(`select * from payment_orders order by reference`)).rows
        eventsBefore = (await client.query(`select * from payment_events order by reference`)).rows
        expect(ordersBefore).toHaveLength(2)
        expect(eventsBefore).toHaveLength(2)
      },
      async (client) => {
        expect((await client.query(`select * from payment_orders order by reference`)).rows).toEqual(ordersBefore)
        expect((await client.query(`select * from payment_events order by reference`)).rows).toEqual(eventsBefore)
        // The constraint is validated against the rows already there, not added NOT VALID
        const valid = await client.query<{ convalidated: boolean }>(`select convalidated from pg_constraint where conname = 'payment_orders_reference' and conrelid = 'payment_orders'::regclass`)
        expect(valid.rows).toEqual([{ convalidated: true }])
        await bothFormsOnly(client)
      },
    )
  })
})
