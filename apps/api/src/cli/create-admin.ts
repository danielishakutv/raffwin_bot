/**
 * Creates the first admin from the server's shell (after that, admins with
 * admins.manage add admins from the admin screen):
 *
 *   pnpm --filter @raffwin/api admin:create --username owner --name "Owner Name" --email owner@example.com --role super_admin
 *   ... --telegram owner_handle   (optional: also binds the old bot sign-in while the bot runs)
 *   ... --telegram first-signin   (first admin only: the first account to complete the bot sign-in claims it)
 *   node --env-file=.env dist/create-admin.js --username ... --name ... --email ... --role ...   (on the server)
 *
 * Prints a generated password ONCE; only its argon2id hash is stored. The
 * email receives the sign-in codes once ZeptoMail is switched on; until then,
 * a first sign-in with nothing else set up enrols an authenticator app.
 */
import { parseArgs } from 'node:util'
import { and, eq, isNull } from 'drizzle-orm'
import { SUPER_ADMIN_ROLE } from '@raffwin/shared/admin-web'
import { appendAudit } from '../admin/audit'
import { createBody, generatePassword } from '../admin/admins'
import { FIRST_SIGNIN_CLAIM } from '../bot/admin-login'
import { hashPassword } from '../admin/session'
import { loadConfig } from '../config'
import { createDb, uniqueViolation } from '../db/client'
import { adminRoles, adminUsers } from '../db/schema'

const USAGE = 'usage: admin:create --username <name> --name "<full name>" --email <address> --role <role key> [--telegram <telegram username> | --telegram first-signin]'

async function main() {
  const { values } = parseArgs({
    options: {
      username: { type: 'string' },
      name: { type: 'string' },
      email: { type: 'string' },
      telegram: { type: 'string' },
      role: { type: 'string' },
    },
  })
  // --telegram first-signin: the first Telegram account to complete the whole bot sign-in claims this admin
  const claim = values.telegram === 'first-signin'
  const parsed = createBody.safeParse({
    username: values.username,
    name: values.name,
    email: values.email,
    telegramUsername: claim ? 'placeholder_ok' : values.telegram,
    role: values.role,
  })
  if (!parsed.success) {
    console.error(parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n'))
    console.error(USAGE)
    process.exit(2)
  }
  const body = { ...parsed.data, telegramUsername: claim ? FIRST_SIGNIN_CLAIM : (parsed.data.telegramUsername ?? null) }
  const config = loadConfig()
  const handle = createDb(config.DATABASE_URL, { max: 1 })
  const password = generatePassword()
  try {
    // A role with no live row holds nothing: refuse it here rather than make an admin who can do nothing
    if (body.role !== SUPER_ADMIN_ROLE) {
      const [live] = await handle.db.select({ key: adminRoles.key }).from(adminRoles).where(and(eq(adminRoles.key, body.role), isNull(adminRoles.archivedAt)))
      if (!live) {
        const keys = await handle.db.select({ key: adminRoles.key }).from(adminRoles).where(isNull(adminRoles.archivedAt))
        console.error(`There is no live role "${body.role}". Roles: ${keys.map((k) => k.key).join(', ')}`)
        process.exit(2)
      }
    }
    await handle.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(adminUsers)
        .values({ name: body.name, username: body.username, email: body.email, telegramUsername: body.telegramUsername, role: body.role, passwordHash: await hashPassword(password) })
        .returning({ id: adminUsers.id })
      if (!row) throw new Error('admin insert returned no row')
      await appendAudit(tx, { adminId: null, action: 'admin.create.cli', targetType: 'admin', targetId: row.id, after: body })
    })
  } catch (error) {
    const c = uniqueViolation(error)
    if (c) {
      console.error(
        c === 'admin_users_username_key'
          ? 'That admin username is taken.'
          : c === 'admin_users_email_key'
            ? 'Another admin already uses that email.'
            : 'That Telegram account is already an admin.',
      )
      process.exit(1)
    }
    throw error
  } finally {
    await handle.close()
  }
  console.log(
    [
      '',
      `Admin created: ${body.name} (${body.role})`,
      `  username:           ${body.username}`,
      `  email:              ${body.email}`,
      `  password (once):    ${password}`,
      claim
        ? '  Telegram account:   the first one to complete the bot sign-in claims this admin'
        : body.telegramUsername
          ? `  Telegram account:   @${body.telegramUsername} (bound on first sign-in)`
          : '  Telegram account:   none',
      '',
      'To sign in: open the admin in a browser and give the master password, the username and the password.',
      'The second step is a code by email once email is switched on; with nothing set up yet, the first',
      'sign-in asks to set up an authenticator app.',
      '',
    ].join('\n'),
  )
}

main().catch((error: unknown) => {
  console.error('could not create the admin:', error)
  process.exit(1)
})
