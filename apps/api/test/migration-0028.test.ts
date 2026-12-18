/**
 * Migration 0028 on a database that already holds Telegram-era data: a schema
 * of its own is migrated to 0027, filled the way the live database is, then
 * migrated to 0028. Every row must survive; typed emails move to
 * email_unverified (two accounts that typed the same address in different
 * case must not block the unique index); old outbox rows become channel
 * 'telegram'; the seeds land.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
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

describe('migration 0028 on existing data', () => {
  it('keeps every row, moves typed emails aside, and seeds roles and providers', async () => {
    const url = inject('testDatabaseUrl')
    const schema = `t_m28_${Date.now()}_${randomBytes(3).toString('hex')}`
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      await client.query(`create schema "${schema}"`)
      await migrateTo(url, schema, migrationsBefore(28))
      await client.query(`set search_path to "${schema}"`)

      // Telegram-era rows, as the live database has them
      const users = await client.query<{ id: string }>(
        `insert into users (telegram_id, username, full_name, referral_code, email, signed_up_at)
         values (900000001, 'legacy_a', 'Ada', 'AAAA2345', 'Ada@Example.com', now()),
                (900000002, 'legacy_b', 'Bola', 'BBBB2345', 'ada@example.com', now()),
                (900000003, 'legacy_c', 'Chi', 'CCCC2345', null, now())
         returning id`,
      )
      const [a, b] = users.rows
      await client.query(
        `insert into notifications (user_id, telegram_id, kind, text, dedupe_key) values ($1, 900000001, 'system', 'hello', 'k1'), ($2, 900000002, 'system', 'hello', 'k1')`,
        [a!.id, b!.id],
      )
      await client.query(`insert into admin_users (name, username, role, telegram_id) values ('Owner', 'owner', 'super_admin', 900000001)`)
      await client.query(`insert into broadcasts (kind, title, text, open_button, audience) values ('announcement', 'Hi', 'Hello all', true, '{"type":"all"}')`)

      await migrateTo(url, schema, MIGRATIONS_DIR)

      const after = await client.query<{ telegram_id: string; email: string | null; email_unverified: string | null; signup_channel: string; password_hash: string | null }>(
        `select telegram_id, email, email_unverified, signup_channel, password_hash from users order by telegram_id`,
      )
      expect(after.rows).toEqual([
        { telegram_id: '900000001', email: null, email_unverified: 'Ada@Example.com', signup_channel: 'telegram', password_hash: null },
        { telegram_id: '900000002', email: null, email_unverified: 'ada@example.com', signup_channel: 'telegram', password_hash: null },
        { telegram_id: '900000003', email: null, email_unverified: null, signup_channel: 'telegram', password_hash: null },
      ])
      const outbox = await client.query<{ channel: string; telegram_id: string }>(`select channel, telegram_id from notifications order by telegram_id`)
      expect(outbox.rows).toEqual([
        { channel: 'telegram', telegram_id: '900000001' },
        { channel: 'telegram', telegram_id: '900000002' },
      ])
      const bc = await client.query<{ channels: string[]; claim_link: boolean }>(`select channels, claim_link from broadcasts`)
      expect(bc.rows).toEqual([{ channels: ['telegram'], claim_link: false }])
      const admin = await client.query<{ role: string; totp_prompt_dismissals: number; enrol_allowed: boolean }>(`select role, totp_prompt_dismissals, enrol_allowed from admin_users`)
      expect(admin.rows).toEqual([{ role: 'super_admin', totp_prompt_dismissals: 0, enrol_allowed: false }])
      const roles = await client.query<{ key: string }>(`select key from admin_roles order by key`)
      expect(roles.rows.map((r) => r.key)).toEqual(['finance', 'raffle_manager', 'super_admin', 'support', 'viewer'])
      const providers = await client.query<{ key: string; enabled: boolean }>(`select key, enabled from integrations order by key`)
      expect(providers.rows).toEqual([
        { key: 'paystack', enabled: false },
        { key: 'termii', enabled: false },
        { key: 'zeptomail', enabled: false },
      ])

      // The moved addresses no longer block a verified one
      await client.query(`update users set email = 'ada@example.com', email_verified_at = now() where telegram_id = 900000003`)
      await expect(client.query(`update users set email = 'ada@example.com', email_verified_at = now() where telegram_id = 900000001`)).rejects.toThrow(/users_email_key/)
    } finally {
      await client.end()
    }
  })
})
