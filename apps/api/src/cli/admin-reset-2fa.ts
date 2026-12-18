/**
 * Clears an admin's second factor from the server's shell, for an admin who
 * lost their authenticator and their recovery codes (spec 8.4.3):
 *
 *   pnpm --filter @raffwin/api admin:reset-2fa --username ada --reason "Lost phone, confirmed by call"
 *   node --env-file=.env dist/admin-reset-2fa.js --username ada --reason "..."   (on the server)
 *
 * The authenticator and every recovery code go, every session and trusted
 * device of that admin ends, and their next sign-in may enrol a new
 * authenticator once (enrol_allowed). Audited, with a security event.
 */
import { parseArgs } from 'node:util'
import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import { resetSecondFactor } from '../admin/totp'
import { loadConfig } from '../config'
import { createDb } from '../db/client'
import { adminUsers } from '../db/schema'
import { recordSecurityEvent } from '../lib/security-events'

const USAGE = 'usage: admin:reset-2fa --username <admin username> --reason "<why, for the audit log>"'

async function main() {
  const { values } = parseArgs({ options: { username: { type: 'string' }, reason: { type: 'string' } } })
  const username = values.username?.trim().toLowerCase()
  const reason = values.reason?.trim() ?? ''
  if (!username || reason.length < 5) {
    console.error(USAGE)
    process.exit(2)
  }
  const config = loadConfig()
  const handle = createDb(config.DATABASE_URL, { max: 1 })
  const log = pino({ level: 'warn' })
  try {
    const [admin] = await handle.db.select().from(adminUsers).where(eq(adminUsers.username, username))
    if (!admin) {
      console.error(`There is no admin with the username ${username}.`)
      process.exit(1)
    }
    const result = await resetSecondFactor({ db: handle.db, now: Date.now }, admin.id, reason)
    await recordSecurityEvent(handle.db, log, {
      severity: 'high',
      category: 'admin',
      kind: 'admin_2fa_reset_from_shell',
      ipHash: null,
      route: 'cli admin:reset-2fa',
      details: { adminId: admin.id, reason, ...result },
    })
    console.log(
      [
        '',
        `Second factor cleared for ${admin.name} (${username}).`,
        `  sessions ended:          ${result.sessionsEnded}`,
        `  trusted devices removed: ${result.devicesRevoked}`,
        `  recovery codes voided:   ${result.recoveryCodesVoided}`,
        '',
        'Their next browser sign-in asks them to set up an authenticator app.',
        '',
      ].join('\n'),
    )
  } finally {
    await handle.close()
  }
}

main().catch((error: unknown) => {
  console.error('could not reset the second factor:', error)
  process.exit(1)
})
