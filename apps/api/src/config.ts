/**
 * Environment, parsed once at start-up. A missing or malformed value stops the
 * process with the variable's name, rather than surfacing later as a 500.
 * See .env.example for every variable and what it is for.
 */
import { z } from 'zod'

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')

/** An empty value in the env file means "not set", as if the line were absent */
const unsetIfEmpty = (v: unknown) => (v === '' ? undefined : v)

const schema = z.object({
  /**
   * Unset means production: an env file that forgets the line must never relax
   * the money and sign-in rules (test Paystack keys and payments, codes in API
   * answers). Local work sets NODE_ENV=development in .env.
   */
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('production'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3100),
  /** Bind address. Production sits behind Apache on the same host, so loopback only. */
  HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z.string().url(),
  /**
   * Token of the old Telegram bot. Optional since the move to the web (17 Dec
   * 2026): it is kept only to reach the people who joined on Telegram (the
   * bot's move notice, the "Telegram old users" channel, legacy sign-in with
   * initData). Unset = nothing Telegram is mounted or sent, and anything
   * Telegram signed is refused.
   */
  BOT_TOKEN: z.preprocess(unsetIfEmpty, z.string().regex(/^\d+:[A-Za-z0-9_-]{30,}$/, 'BOT_TOKEN does not look like a BotFather token').optional()),
  /**
   * Sign-in with Telegram initData (POST /v1/auth/telegram, spec 1.5 and 8.1.12):
   *   legacy (default)  existing accounts that have no password yet; never creates one
   *   off               refused for everyone
   *   full              the old behaviour (finds or creates the account); tests only
   */
  TELEGRAM_LOGIN: z.enum(['legacy', 'off', 'full']).default('legacy'),
  BOT_USERNAME: z.string().regex(/^[A-Za-z0-9_]{5,32}$/).default('raffwin_bot'),
  /** HS256 key for access tokens. Generate with: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))" */
  JWT_SECRET: z.string().min(43, 'JWT_SECRET must be at least 32 random bytes (43 base64url characters)'),
  /** Salt for hashing IP addresses in logs and security events, never stored raw. */
  IP_HASH_SALT: z.string().min(16),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).default(15 * 60),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).default(30),
  /**
   * initData older than this is refused. Telegram signs auth_date when the Mini
   * App opens. The player sign-in (POST /v1/auth/telegram) never accepts more
   * than TELEGRAM_SIGNIN_MAX_AGE_SECONDS (5 minutes) whatever this says: the
   * app posts it the moment it opens, so an older string is a copy.
   */
  INITDATA_MAX_AGE_SECONDS: z.coerce.number().int().min(60).default(60 * 60),
  /**
   * true (default): each initData string may be exchanged for a session once.
   * The web client takes #tgWebAppData off the address before the first
   * render, so a reload no longer sends the same string again. In
   * TELEGRAM_LOGIN=legacy it is single use whatever this says (spec 8.1.12
   * review, AUTH-4). false only matters to the old full mode in tests.
   */
  INITDATA_SINGLE_USE: bool.default(true),
  /** Comma-separated origins allowed to call the API from a browser. */
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  /** Express "trust proxy": 'loopback' when Apache on the same host forwards requests. */
  TRUST_PROXY: z.string().default('loopback'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Git commit, set by the deploy script; reported by /health. */
  GIT_COMMIT: z.string().default('unknown'),
  /**
   * on (default): this process runs the background workers - the bot's outbox
   * sender and the scheduler (broadcast fan-out, reminders, come-back offers).
   * Several processes may all say on: a Postgres advisory lock lets only one
   * work at a time. off: HTTP only (one-off scripts, a read-only replica).
   */
  WORKERS: z.enum(['on', 'off']).default('on'),

  /**
   * How long what every player sees alike (open raffles, winners, feature
   * switches) is served from memory before the database is asked again.
   * 0 turns the cache off. Each API process keeps its own copy.
   */
  LIVE_CACHE_MS: z.coerce.number().int().min(0).max(10_000).default(2000),
  /** How often an open app polls /v1/live, told to the app in each answer (faster near a draw, slower when idle) */
  LIVE_POLL_MS: z.coerce.number().int().min(2000).max(60_000).default(6000),

  /**
   * The player app's own address, e.g. https://test.example.com/ - links in
   * messages, referral and account links, the Paystack callback and the bot's
   * buttons point at it; the webhooks live at <it>/api/...
   */
  PUBLIC_APP_URL: z.preprocess(unsetIfEmpty, z.string().url().startsWith('https://', 'PUBLIC_APP_URL must be an https address').optional()),
  /**
   * The admin's own address (its own host), e.g. https://admin.example.com/.
   * Admin password reset links point at it. Unset = <PUBLIC_APP_URL>/admin,
   * which the player app forwards to the admin.
   */
  ADMIN_APP_URL: z.preprocess(unsetIfEmpty, z.string().url().startsWith('https://', 'ADMIN_APP_URL must be an https address').optional()),
  /**
   * Retired: nothing reads it. The Paystack client (providers/paystack.ts)
   * always calls https://api.paystack.co, and only a vitest-only hook can point
   * it at a stub, so no setting can send the secret key anywhere else. Kept so
   * an existing .env that names it still loads.
   */
  PAYSTACK_API_URL: z.string().url().default('https://api.paystack.co'),
  /** Telegram sends it back in X-Telegram-Bot-Api-Secret-Token on every update. Unset = no webhook route. */
  TELEGRAM_WEBHOOK_SECRET: z
    .string()
    .regex(/^[A-Za-z0-9_-]{24,256}$/, 'TELEGRAM_WEBHOOK_SECRET: 24-256 of A-Z a-z 0-9 _ -')
    .optional(),

  /* Admin ------------------------------------------------------------------ */
  /**
   * argon2id hash of the master password the bot asks for first. Make it with
   *   pnpm --filter @raffwin/api admin:master-hash
   * Unset = admin sign-in through the bot is switched off.
   */
  ADMIN_MASTER_PASSWORD_HASH: z.string().startsWith('$argon2id$').optional(),
  /** The hidden bot command that starts admin sign-in (never listed in the bot's menu) */
  ADMIN_BOT_COMMAND: z.string().regex(/^[a-z0-9_]{4,32}$/, 'ADMIN_BOT_COMMAND: 4-32 of a-z 0-9 _').default('staffdesk'),
  /**
   * 32 random bytes, base64url: encrypts secrets at rest (provider keys in
   * integrations, authenticator secrets). Optional (spec 8.3.5): without it the
   * API starts, nothing secret can be saved, and stored secrets count as not
   * configured.
   */
  ADMIN_DATA_KEY: z.preprocess(unsetIfEmpty, z.string().length(43, 'ADMIN_DATA_KEY must be 32 random bytes, base64url (43 characters)').optional()),
  ADMIN_SESSION_HOURS: z.coerce.number().int().min(1).max(24).default(8),
  ADMIN_IDLE_MINUTES: z.coerce.number().int().min(5).max(240).default(30),
  /** Super admins stay signed in longer between requests (the phone suspends the app in the background) */
  ADMIN_SUPER_IDLE_MINUTES: z.coerce.number().int().min(5).max(480).default(120),

  /* Relay from the sales site's backend (README "Buying Raffs") ------------- */
  /**
   * Shared secret for the signed relay. Unset = no relay routes at all.
   * Generate on the server: openssl rand -hex 32 (64 characters)
   */
  RELAY_SECRET: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/, 'RELAY_SECRET: 32-256 of A-Z a-z 0-9 _ -').optional(),
  /** The previous secret, accepted too while a rotation is under way; remove once the sender has switched */
  RELAY_SECRET_PREVIOUS: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/, 'RELAY_SECRET_PREVIOUS: 32-256 of A-Z a-z 0-9 _ -').optional(),
  /** The unguessable path segment the relay lives under: /internal/<RELAY_PATH>/... */
  RELAY_PATH: z.string().regex(/^[A-Za-z0-9_-]{24,128}$/, 'RELAY_PATH: 24-128 of A-Z a-z 0-9 _ -').optional(),
  /** Optional comma-separated IPs allowed to call the relay. Unset = any address (the signature still applies). */
  RELAY_ALLOWED_IPS: z
    .string()
    .optional()
    .transform((v) =>
      (v ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  /**
   * Where the caller's address comes from for RELAY_ALLOWED_IPS. Unset = the
   * address Express sees (TRUST_PROXY). Behind Cloudflare: cf-connecting-ip.
   */
  RELAY_CLIENT_IP_HEADER: z
    .string()
    .regex(/^[a-z0-9-]{3,64}$/)
    .optional(),
  /**
   * Folder for the database dump taken right before every data reset or
   * player delete (super admin). Unset = both are switched off: nothing is
   * wiped without a copy to restore. On the server: /srv/<env>/backups, which
   * the service unit must list in ReadWritePaths.
   */
  RESET_BACKUP_DIR: z.string().min(1).optional(),
  /** pg_dump to run for that copy; its major version must not be older than the server's */
  PG_DUMP_BIN: z.string().min(1).default('pg_dump'),
  /**
   * Limits that copy to these schemas (comma-separated), for a database shared
   * with something else: pg_dump locks every table it dumps, so a database
   * holding many other schemas can run out of lock slots. Unset = the whole
   * database, which is right on the servers (Raffle Win's tables and drizzle's
   * migration record). The tests set it to the run's own schema.
   */
  RESET_BACKUP_SCHEMAS: z.preprocess(
    unsetIfEmpty,
    z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*(,[A-Za-z_][A-Za-z0-9_]*)*$/, 'RESET_BACKUP_SCHEMAS is a comma-separated list of schema names')
      .optional(),
  ),
})

// Rules that need two variables at once
const checked = schema.superRefine((c, ctx) => {
  const relaxed = isDevOrTest(c)
  if (relaxed) return
  // NODE_ENV falls back to production, so say so: a local run that forgot it fails here, not later
  const env = `NODE_ENV is ${c.NODE_ENV}; set NODE_ENV=development for local work`
  if (!c.PAYSTACK_API_URL.startsWith('https://')) {
    ctx.addIssue({ code: 'custom', path: ['PAYSTACK_API_URL'], message: `PAYSTACK_API_URL must be https outside development and test (${env})` })
  }
  // 'full' finds or creates accounts from Telegram initData alone, bypassing phone and email sign-up
  if (c.TELEGRAM_LOGIN === 'full') {
    ctx.addIssue({ code: 'custom', path: ['TELEGRAM_LOGIN'], message: `TELEGRAM_LOGIN=full is for tests only; use legacy or off (${env})` })
  }
  // These origins are trusted for refresh and logout too (web-auth/sessions.ts allowedOrigins)
  const plain = c.CORS_ORIGINS.filter((o) => !o.startsWith('https://'))
  if (plain.length) {
    ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: `CORS_ORIGINS must list https origins only, not ${plain.join(', ')} (${env})` })
  }
})

/**
 * The only environments where a one-time code may come back in an answer
 * (devCode) or a cookie may drop Secure. An allow-list: staging, production
 * and anything added later behave as production, because the public test site
 * runs as staging and a devCode there lets anyone take over any account.
 */
export function isDevOrTest(config: { NODE_ENV: string }): boolean {
  return config.NODE_ENV === 'development' || config.NODE_ENV === 'test'
}

/**
 * Settings whose absence quietly switches a feature off. Logged as warnings at
 * start (server.ts) so a server that cannot sign anyone up says why.
 */
export function startupWarnings(c: Config): string[] {
  const out: string[] = []
  if (!c.PUBLIC_APP_URL) out.push('PUBLIC_APP_URL is not set: top-up, account links, unsubscribe links and links in messages are off.')
  if (!c.ADMIN_APP_URL) out.push(`ADMIN_APP_URL is not set: admin password reset links point at ${c.PUBLIC_APP_URL ? '<PUBLIC_APP_URL>/admin' : 'nothing (PUBLIC_APP_URL is not set either)'}.`)
  if (!c.ADMIN_DATA_KEY) out.push('ADMIN_DATA_KEY is not set: no provider key or authenticator can be saved, so SMS, email, Paystack (and with them sign-up and top-up) stay off.')
  if (!c.BOT_TOKEN) out.push('BOT_TOKEN is not set: nothing is sent on Telegram and Telegram sign-in is refused.')
  return out
}

export type Config = z.infer<typeof schema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = checked.safeParse(env)
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
    throw new Error(`Invalid API environment:\n${lines.join('\n')}`)
  }
  return parsed.data
}
