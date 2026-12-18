/**
 * Sets the master password (the first of the three admin sign-in secrets)
 * from the server's shell, for when no super admin can reset it from the
 * admin (spec 8.4.3). Typed twice at a hidden prompt, so it never lands in
 * shell history; only its argon2id hash is stored, in admin_master_secret,
 * which wins over ADMIN_MASTER_PASSWORD_HASH in .env. Every bot sign-in
 * lockout ends with it. Audited.
 *
 *   pnpm --filter @raffwin/api admin:set-master
 *   node --env-file=.env dist/admin-set-master.js   (on the server)
 */
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { sql } from 'drizzle-orm'
import { appendAudit } from '../admin/audit'
import { hashPassword } from '../admin/session'
import { loadConfig } from '../config'
import { createDb } from '../db/client'
import { adminLoginFlows, adminMasterSecret } from '../db/schema'

function ask(question: string): Promise<string> {
  let muted = false
  const output = new Writable({
    write(chunk, _enc, done) {
      if (!muted) process.stdout.write(chunk)
      done()
    },
  })
  const rl = createInterface({ input: process.stdin, output, terminal: true })
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close()
      process.stdout.write('\n')
      resolve(answer)
    })
    muted = true
  })
}

async function main() {
  const first = await ask('New master password (hidden): ')
  // Every sign-in trims what is typed, so a space at either end could never be matched
  if (first !== first.trim()) {
    console.error('No spaces at the start or the end, please.')
    process.exit(2)
  }
  if (first.length < 16) {
    console.error('Use at least 16 characters.')
    process.exit(2)
  }
  if ((await ask('Again: ')) !== first) {
    console.error('The two entries differ. Nothing was changed.')
    process.exit(2)
  }
  const config = loadConfig()
  const handle = createDb(config.DATABASE_URL, { max: 1 })
  try {
    const passwordHash = await hashPassword(first)
    const now = new Date()
    const flowsCleared = await handle.db.transaction(async (tx) => {
      await tx
        .insert(adminMasterSecret)
        .values({ id: 'master', passwordHash, changedByAdminId: null, changedAt: now })
        .onConflictDoUpdate({ target: adminMasterSecret.id, set: { passwordHash, changedByAdminId: null, changedAt: now } })
      // The bot sign-in lockout guards guesses at the master; a new master ends every lockout
      const cleared = await tx
        .update(adminLoginFlows)
        .set({ step: 'idle', username: null, failedCount: 0, lockedUntil: null, updatedAt: sql`now()` })
        .where(sql`${adminLoginFlows.lockedUntil} is not null or ${adminLoginFlows.failedCount} > 0`)
        .returning({ id: adminLoginFlows.telegramId })
      await appendAudit(tx, { adminId: null, action: 'admin.master.set_from_shell', targetType: 'system', targetId: 'master', after: { lockoutsCleared: cleared.length } })
      return cleared.length
    })
    console.log(`\nThe master password is set. It works from the next sign-in.${flowsCleared ? ` ${flowsCleared} bot sign-in lockout(s) cleared.` : ''}\n`)
  } finally {
    await handle.close()
  }
}

main().catch((error: unknown) => {
  console.error('could not set the master password:', error)
  process.exit(1)
})
