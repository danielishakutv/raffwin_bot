/**
 * Database schema, milestone 1: accounts, sessions, addresses, security events.
 * docs/ARCHITECTURE.md section 4 is the full model; tables arrive with the
 * milestone that uses them.
 *
 * Production runs PostgreSQL 14, development 17: nothing here
 * may need a feature newer than 14.
 */
import { sql } from 'drizzle-orm'
import type { Audience, EntryCondition, PlayerEventKind, ImageStyle, RaffleImage, RaffleOutcome, RafflePlan, SystemTag, TagColor } from '@raffwin/shared'
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  customType,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()

/** How an account first came to exist: opened in Telegram, or signed up on the web with a phone or an email. */
export const SIGNUP_CHANNELS = ['telegram', 'phone', 'email'] as const

/**
 * One row per player. Until 17 Dec 2026 every account was a Telegram account
 * (telegram_id set, no password). Since the move to the web an account is a
 * verified phone or email plus a password, and telegram_id is null for it.
 *
 * A legacy account is a row with telegram_id set and password_hash null: its
 * balance and history stay on the row, and it becomes a web account the moment
 * its owner sets a password (claimed_at).
 *
 * phone and email only ever hold VERIFIED values. What a player typed into the
 * old profile form without proof was moved to email_unverified by migration 0028.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Null for accounts made on the web. Unique where set (a unique index allows many nulls). */
    telegramId: bigint('telegram_id', { mode: 'number' }),
    // What Telegram reported on the latest auth; display only, never trusted for identity
    tgUsername: text('tg_username'),
    tgFirstName: text('tg_first_name'),
    tgLastName: text('tg_last_name'),
    tgLanguageCode: text('tg_language_code'),
    tgIsPremium: boolean('tg_is_premium').notNull().default(false),
    tgPlatform: text('tg_platform'),

    // Raffle Win profile, set at sign-up. Usernames are stored lower-case.
    username: text('username'),
    fullName: text('full_name'),
    /** Verified only, lower-case; unique (users_email_key on lower(email)) */
    email: text('email'),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    /** An address typed before emails were verified (moved here by migration 0028). Never used to sign in or to send. */
    emailUnverified: text('email_unverified'),
    /** Verified only, E.164 (+234...); unique (users_phone_key) */
    phone: text('phone'),
    phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),

    /** argon2id (admin/session.ts hashPassword). Null = a legacy Telegram account nobody has claimed yet. */
    passwordHash: text('password_hash'),
    passwordSetAt: timestamp('password_set_at', { withTimezone: true }),
    /** When a legacy Telegram account got its password (and so stopped being messaged by the bot) */
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    signupChannel: text('signup_channel', { enum: SIGNUP_CHANNELS }).notNull().default('telegram'),

    status: text('status', { enum: ['active', 'suspended', 'banned'] }).notNull().default('active'),
    referralCode: text('referral_code').notNull(),
    /** The referral code seen on the first open(s) before sign-up; resolved at sign-up. */
    pendingReferralCode: text('pending_referral_code'),
    referredByUserId: uuid('referred_by_user_id').references((): AnyPgColumn => users.id),
    referredAt: timestamp('referred_at', { withTimezone: true }),

    contactWhatsapp: boolean('contact_whatsapp').notNull().default(true),
    contactTelegram: boolean('contact_telegram').notNull().default(true),
    contactEmail: boolean('contact_email').notNull().default(false),

    /** Maintained in the same transaction as every ledger row (milestone 2). */
    balanceCache: integer('balance_cache').notNull().default(0),

    /** Set on first open (there is no sign-up form since 16 Oct) */
    signedUpAt: timestamp('signed_up_at', { withTimezone: true }),
    /** Name, verified phone and delivery point all given on the KYC page */
    kycCompletedAt: timestamp('kyc_completed_at', { withTimezone: true }),
    onboardingCompletedAt: timestamp('onboarding_completed_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),

    /* Bot messages (reminders, offers, announcements) ----------------------- */
    /** Telegram refused a message because the player blocked the bot (or left); cleared when they start it again */
    botBlockedAt: timestamp('bot_blocked_at', { withTimezone: true }),
    /** The player turned reminders and offers off (app, or the button under a reminder) */
    remindersOptOutAt: timestamp('reminders_opt_out_at', { withTimezone: true }),
    /** When the next inactivity reminder is due: last open + 6..10 h (random), reset on every open */
    nextReminderAt: timestamp('next_reminder_at', { withTimezone: true }),
    /** Reminders sent since the player last opened the app */
    remindersSinceOpen: integer('reminders_since_open').notNull().default(0),
    lastReminderAt: timestamp('last_reminder_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('users_telegram_id_key').on(t.telegramId),
    index('users_next_reminder_idx').on(t.nextReminderAt).where(sql`${t.nextReminderAt} is not null`),
    index('users_last_seen_idx').on(t.lastSeenAt),
    uniqueIndex('users_username_key').on(t.username).where(sql`${t.username} is not null`),
    // One verified phone, one account (section 5)
    uniqueIndex('users_phone_key').on(t.phone).where(sql`${t.phone} is not null`),
    // One verified email, one account. Created by migration 0028 after the unverified addresses were moved away.
    uniqueIndex('users_email_key').on(sql`lower(${t.email})`).where(sql`${t.email} is not null`),
    uniqueIndex('users_referral_code_key').on(t.referralCode),
    index('users_referred_by_idx').on(t.referredByUserId),
  ],
)

/**
 * Refresh-token sessions. Each refresh replaces the row with a new one in the
 * same family; presenting a token that was already replaced means it was
 * copied, and the whole family is revoked.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    familyId: uuid('family_id').notNull(),
    /** sha256 of the opaque refresh token; the token itself is never stored */
    refreshTokenHash: text('refresh_token_hash').notNull(),
    replacedBySessionId: uuid('replaced_by_session_id'),
    ipHash: text('ip_hash'),
    userAgent: text('user_agent'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
    /**
     * First set when the session authenticates a request (requireAuth). Null on a
     * session made by a rotation means its answer never reached the client, so
     * the token before it may be rotated again (spec 8.1.3).
     */
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    /** What the player sees under "Signed-in devices", e.g. "Chrome on Android" */
    deviceLabel: text('device_label'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('sessions_refresh_token_hash_key').on(t.refreshTokenHash),
    index('sessions_user_idx').on(t.userId),
    index('sessions_family_idx').on(t.familyId),
  ],
)

/** Every initData string exchanged for a session, for replay detection. */
export const initDataUses = pgTable('initdata_uses', {
  /** sha256 of the full initData string */
  hash: text('hash').primaryKey(),
  telegramId: bigint('telegram_id', { mode: 'number' }).notNull(),
  useCount: integer('use_count').notNull().default(1),
  /** auth_date + max age: past this the row has no further use */
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  firstUsedAt: createdAt(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * DEPRECATED (16 Oct): street addresses are no longer collected; prizes go to
 * the winner's nearest motor park (delivery_points). Kept, unused, rather
 * than dropped, so no migration removes data.
 */
export const addresses = pgTable('addresses', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id),
  street: text('street').notNull(),
  city: text('city').notNull(),
  state: text('state').notNull(),
  landmark: text('landmark').notNull().default(''),
  phone: text('phone').notNull().default(''),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

/**
 * Rejected or suspicious requests (section 9). Insert-only from the API.
 * fingerprint groups repeats: ip_hash + category + route.
 */
export const securityEvents = pgTable(
  'security_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    severity: text('severity', { enum: ['low', 'medium', 'high', 'critical'] }).notNull(),
    category: text('category', {
      // TypeScript only (no database CHECK): 'account', 'payment' and 'messaging' arrived with the web platform
      enum: ['auth', 'initdata', 'webhook', 'ratelimit', 'waf', 'fraud', 'admin', 'integrity', 'relay', 'account', 'payment', 'messaging'],
    }).notNull(),
    /** Short machine name of what happened, e.g. initdata_bad_hash */
    kind: text('kind').notNull(),
    fingerprint: text('fingerprint').notNull(),
    ipHash: text('ip_hash'),
    userId: uuid('user_id'),
    route: text('route'),
    requestId: text('request_id'),
    details: jsonb('details').notNull().default({}),
    actionTaken: text('action_taken', { enum: ['none', 'throttled', 'blocked', 'banned'] })
      .notNull()
      .default('none'),
  },
  (t) => [
    index('security_events_occurred_idx').on(t.occurredAt),
    index('security_events_fingerprint_idx').on(t.fingerprint, t.occurredAt),
    // Sign-in locks count failures of one kind inside a short window (spec 8.1.5)
    index('security_events_kind_idx').on(t.kind, t.occurredAt),
  ],
)

/**
 * Where a winner collects a physical prize: their city and the nearest motor
 * park, never a house address (security decision of 16 Oct). Filled on the
 * KYC page together with the name and the Telegram-verified phone.
 */
export const deliveryPoints = pgTable('delivery_points', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id),
  state: text('state').notNull(),
  city: text('city').notNull(),
  motorPark: text('motor_park').notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

/**
 * A referral code seen by the bot before the person ever opened the app
 * (`/start ref_<code>` from a https://t.me/<bot>?start=ref_<code> link). Used
 * once, when that Telegram account's app account is created. First invite wins.
 */
export const referralHints = pgTable('referral_hints', {
  telegramId: bigint('telegram_id', { mode: 'number' }).primaryKey(),
  code: text('code').notNull(),
  createdAt: createdAt(),
})

export type UserRow = typeof users.$inferSelect
export type SessionRow = typeof sessions.$inferSelect
export type AddressRow = typeof addresses.$inferSelect
export type DeliveryPointRow = typeof deliveryPoints.$inferSelect

/* ============================================================================
 * Milestone 2: settings, rates, raffles, entries, ledger, referrals, admin
 * ========================================================================== */

/** Remote config and feature flags, edited from the admin (the rate base needs approval). */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedByAdminId: uuid('updated_by_admin_id'),
  updatedAt: updatedAt(),
})

/**
 * One quote per clock hour, issued on first use by whoever asks first (the
 * unique hour_start makes concurrent issuers agree). Rates are integers in
 * millionths of a Star per Raff, so no float ever touches money.
 */
export const rateQuotes = pgTable(
  'rate_quotes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    hourStart: timestamp('hour_start', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Quotes before 19 Oct were in Stars; null since the naira base */
    starsPerRaffMicro: integer('stars_per_raff_micro'),
    baseStarsPerRaffMicro: integer('base_stars_per_raff_micro'),
    /** Signed move from the base in millionths, e.g. -84000 = -8.4% */
    moveMicro: integer('move_micro').notNull(),
    /** The price of one Raff this hour, in kobo. What a purchase is credited at. */
    nairaPerRaffKobo: integer('naira_per_raff_kobo').notNull(),
    /** The admin's base the move was applied to; null on the old Stars quotes */
    baseNairaPerRaffKobo: integer('base_naira_per_raff_kobo'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('rate_quotes_hour_start_key').on(t.hourStart)],
)

export const RAFFLE_KINDS = ['phone', 'laptop', 'tv', 'earbuds', 'powerbank', 'voucher', 'console'] as const

export const raffles = pgTable(
  'raffles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    prizeName: text('prize_name').notNull(),
    model: text('model').notNull().default(''),
    category: text('category').notNull(),
    kind: text('kind', { enum: RAFFLE_KINDS }).notNull(),
    hue: integer('hue').notNull().default(260),
    /** https address or /v1/media/<id> (an upload in the media table); null = drawn illustration */
    imageUrl: text('image_url'),
    /** Crop, position, spacing and look of the photo (image-style.ts); null = the default */
    imageStyle: jsonb('image_style').$type<ImageStyle>(),
    /** Every photo, cover first; image_url and image_style always copy the first. Empty on raffles from before 11 Dec */
    images: jsonb('images').$type<RaffleImage[]>().notNull().default([]),
    /** Who may enter (player tags): empty include = everyone */
    audience: jsonb('audience').$type<Audience>().notNull().default({ include: [], exclude: [], rules: [], winRules: [] }),
    marketPriceNaira: integer('market_price_naira').notNull(),
    /** Fixed once the raffle opens */
    entryPriceRaffs: integer('entry_price_raffs').notNull(),
    entriesTarget: integer('entries_target').notNull(),
    /** Maintained inside the entry transaction, under the raffle's row lock */
    entriesCount: integer('entries_count').notNull().default(0),
    deadline: timestamp('deadline', { withTimezone: true }).notNull(),
    status: text('status', { enum: ['draft', 'open', 'drawing', 'drawn', 'cancelled'] }).notNull().default('draft'),
    description: text('description').notNull().default(''),
    rules: jsonb('rules').$type<string[]>().notNull().default([]),
    /** sha256 of the secret seed, published when the raffle opens (milestone 4) */
    seedCommitment: text('seed_commitment'),
    /**
     * The secret seed behind seed_commitment (32 random bytes, hex). Never shown
     * before the draw; published with the winners so anyone can re-run it.
     */
    drawSeed: text('draw_seed'),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    drawnAt: timestamp('drawn_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    /**
     * Deleted by an admin (20 Oct): gone from the Mini App for every player
     * (entrants and winners included) and from the admin raffle list. Never
     * from the database: entries, ledger lines, winners and the audit trail stay.
     */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedByAdminId: uuid('deleted_by_admin_id'),
    /**
     * Archived (drawn or cancelled raffles only): gone from the Mini App for
     * every player, still in the admin under Archived, and can be unarchived.
     */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    archivedByAdminId: uuid('archived_by_admin_id'),
    createdByAdminId: uuid('created_by_admin_id'),
    /** "Run again": the raffle this draft was copied from (which itself never changes) */
    copiedFromRaffleId: uuid('copied_from_raffle_id').references((): AnyPgColumn => raffles.id),
    /**
     * The money guard (10 Dec): 'sell_out' draws a few minutes after the
     * threshold is sold; 'dated' draws at the deadline. Below the threshold at
     * the deadline, `fallback` decides: refund, or a consolation draw of
     * airtime, data or Raffs. Raffles from before the guard are 'classic'.
     */
    mode: text('mode', { enum: ['classic', 'sell_out', 'dated'] }).notNull().default('classic'),
    /** Entries that unlock the prizes; for drafts the admin's choice, null = the guard's target */
    threshold: integer('threshold'),
    fallback: text('fallback', { enum: ['refund', 'airtime', 'data', 'raffs'] }).notNull().default('refund'),
    /** Delivery budget per physical prize, in naira */
    deliveryNaira: integer('delivery_naira').notNull().default(0),
    /** The guard's numbers, locked when the raffle opens (RafflePlan in @raffwin/shared) */
    plan: jsonb('plan').$type<RafflePlan>(),
    /** How the draw ended: prizes drawn, or a consolation draw (shape, pool) */
    outcome: jsonb('outcome').$type<RaffleOutcome>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('raffles_slug_key').on(t.slug), index('raffles_status_deadline_idx').on(t.status, t.deadline)],
)

export const rafflePrizes = pgTable(
  'raffle_prizes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    raffleId: uuid('raffle_id')
      .notNull()
      .references(() => raffles.id),
    position: integer('position').notNull(),
    prizeItem: text('prize_item').notNull(),
    prizeType: text('prize_type', { enum: ['physical', 'raffs_credit'] }).notNull(),
    /** For raffs_credit prizes: credited to the winner by the draw */
    raffsValue: integer('raffs_value').notNull().default(0),
    /** What this prize costs Raffle Win to buy, in Naira (physical prizes); for finance */
    costNaira: integer('cost_naira').notNull().default(0),
    winnerUserId: uuid('winner_user_id').references(() => users.id),
    winnerTicket: integer('winner_ticket'),
    fulfilmentStatus: text('fulfilment_status', {
      enum: ['pending', 'contacted', 'confirmed', 'dispatched', 'delivered', 'forfeited'],
    }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('raffle_prizes_position_key').on(t.raffleId, t.position)],
)

/**
 * A consolation draw's winners (money guard, 10 Dec): at most 3 per raffle.
 * Raffs rewards are credited by the draw ('credited'); airtime and data wait
 * for an admin to send them by hand ('pending' -> 'sent'), or a provider later.
 * The phone is the one on file at the draw, so the admin knows where to send.
 */
/**
 * Player tags (11 Dec): admin labels on players. A raffle can be limited to
 * some tags or keep some out; a tag that blocks entries keeps its players out
 * of every raffle. Archived, never deleted: raffles may still name it.
 */
/**
 * Entry rules (owner, 11 Dec): reusable conditions to enter a raffle, ticked
 * on raffles by id (raffles.audience.rules). Winner rules are the same shape
 * with purpose 'win', ticked in raffles.audience.winRules and checked at the
 * draw. Two lists: purpose is fixed when a rule is made. Archived, never deleted.
 */
export const entryRules = pgTable(
  'entry_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    match: text('match', { enum: ['all', 'any'] }).notNull().default('all'),
    purpose: text('purpose', { enum: ['entry', 'win'] }).notNull().default('entry'),
    conditions: jsonb('conditions').$type<EntryCondition[]>().notNull(),
    createdByAdminId: uuid('created_by_admin_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('entry_rules_name_key').on(sql`lower(${t.name})`)],
)

export const playerTags = pgTable(
  'player_tags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    color: text('color').$type<TagColor>().notNull().default('slate'),
    description: text('description').notNull().default(''),
    /** Players see the name on raffles limited to it */
    public: boolean('public').notNull().default(false),
    /** Given to every new player at sign-up */
    isDefault: boolean('is_default').notNull().default(false),
    blocksEntries: boolean('blocks_entries').notNull().default(false),
    /** Built-in tags cannot be archived or lose what makes them special */
    system: text('system').$type<SystemTag>(),
    createdByAdminId: uuid('created_by_admin_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('player_tags_name_key').on(sql`lower(${t.name})`), uniqueIndex('player_tags_system_key').on(t.system)],
)

export const userTags = pgTable(
  'user_tags',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tagId: uuid('tag_id')
      .notNull()
      .references(() => playerTags.id),
    /** Null when given automatically (the default tag at sign-up) */
    addedByAdminId: uuid('added_by_admin_id'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('user_tags_pkey_idx').on(t.userId, t.tagId), index('user_tags_tag_idx').on(t.tagId)],
)

export const consolationRewards = pgTable(
  'consolation_rewards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    raffleId: uuid('raffle_id')
      .notNull()
      .references(() => raffles.id),
    position: integer('position').notNull(),
    /** Null only once the winner deleted their account */
    userId: uuid('user_id').references(() => users.id),
    ticket: integer('ticket').notNull(),
    kind: text('kind', { enum: ['airtime', 'data', 'raffs'] }).notNull(),
    amountNaira: integer('amount_naira').notNull(),
    /** Raffs credited (kind 'raffs'), else 0 */
    raffs: integer('raffs').notNull().default(0),
    phone: text('phone'),
    status: text('status', { enum: ['pending', 'sent', 'credited'] }).notNull(),
    network: text('network'),
    /** The provider's or the admin's reference for the top-up */
    sentReference: text('sent_reference'),
    sentNote: text('sent_note'),
    sentByAdminId: uuid('sent_by_admin_id'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('consolation_rewards_place_key').on(t.raffleId, t.position),
    index('consolation_rewards_status_idx').on(t.status, t.createdAt),
  ],
)

/**
 * A promotion's loss (owner, 11 Dec): a raffle a super admin chose to draw
 * below its cost. Recorded once, when its prizes are drawn, as marketing
 * cost; never edited or deleted (except by the data reset).
 */
export const marketingCosts = pgTable(
  'marketing_costs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    raffleId: uuid('raffle_id')
      .notNull()
      .references(() => raffles.id),
    amountNaira: integer('amount_naira').notNull(),
    /** Prizes and delivery, as locked when the raffle opened */
    costNaira: integer('cost_naira').notNull(),
    /** What the sold entries brought in at the base price, after fees, referrals and free Raffs */
    incomeNaira: integer('income_naira').notNull(),
    sold: integer('sold').notNull(),
    reason: text('reason').notNull(),
    approvedByAdminId: uuid('approved_by_admin_id'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('marketing_costs_raffle_key').on(t.raffleId), index('marketing_costs_created_idx').on(t.createdAt)],
)

export const entries = pgTable(
  'entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    raffleId: uuid('raffle_id')
      .notNull()
      .references(() => raffles.id),
    qty: integer('qty').notNull(),
    raffsSpent: integer('raffs_spent').notNull(),
    /** Contiguous, assigned under the raffle's row lock; inclusive */
    ticketFrom: integer('ticket_from').notNull(),
    ticketTo: integer('ticket_to').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('entries_idempotency_key').on(t.userId, t.idempotencyKey),
    uniqueIndex('entries_ticket_from_key').on(t.raffleId, t.ticketFrom),
    index('entries_user_idx').on(t.userId, t.createdAt),
    index('entries_raffle_idx').on(t.raffleId, t.createdAt),
  ],
)

export const LEDGER_TYPES = [
  'purchase',
  'entry',
  'bonus',
  'prize',
  'refund',
  'referral',
  'referral_reversal',
  'adjustment',
  /** Raffs received from another player (raffs_transfers) */
  'transfer_in',
  /** Raffs sent to another player */
  'transfer_out',
  /** A voucher code redeemed in the Mini App (vouchers) */
  'voucher',
] as const

/**
 * Every Raffs movement. Insert-only; a user's balance is SUM(raffs), and
 * users.balance_cache is kept equal to it in the same transaction.
 */
export const ledger = pgTable(
  'ledger',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    type: text('type', { enum: LEDGER_TYPES }).notNull(),
    raffs: integer('raffs').notNull(),
    stars: integer('stars'),
    referenceType: text('reference_type'),
    referenceId: uuid('reference_id'),
    note: text('note').notNull(),
    /** Balance after this row, for statements and the nightly integrity check */
    balanceAfter: integer('balance_after').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('ledger_user_idx').on(t.userId, t.createdAt),
    index('ledger_reference_idx').on(t.referenceType, t.referenceId),
  ],
)

/** Where a purchase was paid: the separate sales site (through the relay), or a top-up order inside the app */
export const PURCHASE_ORIGINS = ['sales_site', 'in_app'] as const

/**
 * Raffs bought with naira: on the sales site (credited through the relay) or
 * inside the app (a settled payment_orders row). Insert-only.
 * The payment reference is unique: a repeat of the same payment can never
 * credit twice. Amounts are what the buyer was quoted, checked against the
 * hourly quote they name (services/purchases.ts, services/topup).
 */
export const purchases = pgTable(
  'purchases',
  {
    id: uuid('id').primaryKey(),
    reference: text('reference').notNull(),
    source: text('source', { enum: ['paystack'] }).notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /** Null for a buyer with no Telegram account */
    telegramId: bigint('telegram_id', { mode: 'number' }),
    /** The sales site's quote, or the payment_orders id for an in-app top-up */
    quoteId: uuid('quote_id').notNull(),
    origin: text('origin', { enum: PURCHASE_ORIGINS }).notNull().default('sales_site'),
    nairaKobo: integer('naira_kobo').notNull(),
    rateId: uuid('rate_id')
      .notNull()
      .references(() => rateQuotes.id),
    nairaPerRaffKobo: integer('naira_per_raff_kobo').notNull(),
    baseRaffs: integer('base_raffs').notNull(),
    bonusRaffs: integer('bonus_raffs').notNull(),
    raffs: integer('raffs').notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }).notNull(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledger.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('purchases_reference_key').on(t.reference), index('purchases_user_idx').on(t.userId, t.createdAt), index('purchases_created_idx').on(t.createdAt)],
)

/**
 * Vouchers sold offline by vendors. An admin asks for a batch (vendor, value,
 * how many) and a second admin approves it; the codes are then generated and
 * handed over once (services/vouchers.ts). Only a SHA-256 of each code is
 * stored: 16 random characters from a 32-letter alphabet are 80 bits, beyond
 * guessing, and a stolen table cannot be turned back into codes.
 */
export const voucherBatches = pgTable(
  'voucher_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    vendor: text('vendor').notNull(),
    note: text('note').notNull().default(''),
    valueRaffs: integer('value_raffs').notNull(),
    codeCount: integer('code_count').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    approvalId: uuid('approval_id').references(() => approvals.id),
    requestedByAdminId: uuid('requested_by_admin_id')
      .notNull()
      .references(() => adminUsers.id),
    /** Set once, when the codes were generated and handed to an admin; never again */
    codesIssuedAt: timestamp('codes_issued_at', { withTimezone: true }),
    codesIssuedByAdminId: uuid('codes_issued_by_admin_id').references(() => adminUsers.id),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidedByAdminId: uuid('voided_by_admin_id').references(() => adminUsers.id),
    voidReason: text('void_reason'),
    createdAt: createdAt(),
  },
  (t) => [index('voucher_batches_created_idx').on(t.createdAt)],
)

export const vouchers = pgTable(
  'vouchers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => voucherBatches.id),
    codeHash: text('code_hash').notNull(),
    /** The last 4 characters, so support can talk about a code without holding it */
    codeTail: text('code_tail').notNull(),
    status: text('status', { enum: ['active', 'redeemed', 'void'] }).notNull().default('active'),
    redeemedByUserId: uuid('redeemed_by_user_id').references(() => users.id),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    ledgerId: uuid('ledger_id').references(() => ledger.id),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidedByAdminId: uuid('voided_by_admin_id').references(() => adminUsers.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('vouchers_code_hash_key').on(t.codeHash), index('vouchers_batch_idx').on(t.batchId, t.status), index('vouchers_redeemed_by_idx').on(t.redeemedByUserId)],
)

export const referralEarnings = pgTable(
  'referral_earnings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    referrerUserId: uuid('referrer_user_id')
      .notNull()
      .references(() => users.id),
    referredUserId: uuid('referred_user_id')
      .notNull()
      .references(() => users.id),
    entryId: uuid('entry_id')
      .notNull()
      .references(() => entries.id),
    raffs: integer('raffs').notNull(),
    ledgerId: uuid('ledger_id')
      .notNull()
      .references(() => ledger.id),
    reversedAt: timestamp('reversed_at', { withTimezone: true }),
    reversalLedgerId: uuid('reversal_ledger_id').references(() => ledger.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('referral_earnings_entry_key').on(t.entryId),
    index('referral_earnings_referrer_idx').on(t.referrerUserId, t.createdAt),
  ],
)

/* Admin ------------------------------------------------------------------- */

/** The five roles every installation starts with (seeded into admin_roles by migration 0028) */
export const ADMIN_ROLES = ['super_admin', 'raffle_manager', 'finance', 'support', 'viewer'] as const
export type BuiltInAdminRole = (typeof ADMIN_ROLES)[number]
/**
 * A role key: one of the built-in ones or a role made in Settings > Roles
 * (admin_roles.key). 'super_admin' is the system role and is compared literally.
 */
export type AdminRole = string
/** The one role that always holds every permission and can never be edited, renamed or archived */
export const SUPER_ADMIN_ROLE = 'super_admin'

export const adminUsers = pgTable(
  'admin_users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * Two ways in (decision of 16 Oct):
     *  - Telegram: opening the bot as this Telegram account is enough. The id
     *    is linked automatically the first time the account whose username
     *    matches telegram_username opens the bot.
     *  - Browser: the secret admin URL, the master password, then username + password.
     */
    telegramId: bigint('telegram_id', { mode: 'number' }),
    /** Lower-case, without @; used only to link telegram_id on first open */
    telegramUsername: text('telegram_username'),
    /** Browser sign-in name, lower-case */
    username: text('username'),
    /** argon2id; null = this admin works from Telegram only */
    passwordHash: text('password_hash'),
    /** Stored lower-case. Written only by admin creation and the admin's own change-email flow (spec 8.4.2) */
    email: text('email'),
    /** Set when a code sent to the address was typed back (a sign-in code or the change-email code) */
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    /** Optional, E.164: where a test SMS from the announcement form goes */
    phone: text('phone'),
    name: text('name').notNull(),
    /** The CONFIRMED authenticator secret, AES-256-GCM with ADMIN_DATA_KEY (lib/admin-crypto.ts). Enrolled = totp_confirmed_at is set. */
    totpSecretEnc: text('totp_secret_enc'),
    /** Last accepted TOTP time step, so one code cannot be used twice */
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
    totpConfirmedAt: timestamp('totp_confirmed_at', { withTimezone: true }),
    /** A secret offered by /me/totp/start and not yet confirmed with a code; replaced by every new start */
    totpPendingSecretEnc: text('totp_pending_secret_enc'),
    totpPendingAt: timestamp('totp_pending_at', { withTimezone: true }),
    /** Times the "protect this account" card was dismissed; after three the admin must enrol (spec 8.4.4) */
    totpPromptDismissals: integer('totp_prompt_dismissals').notNull().default(0),
    /**
     * Set by the server-shell command admin:reset-2fa: this admin may finish one
     * sign-in by enrolling an authenticator (method 'enrol'). Cleared when used.
     */
    enrolAllowed: boolean('enrol_allowed').notNull().default(false),
    /** A key of admin_roles. No foreign key: an admin whose role has no live row simply has no permissions. */
    role: text('role').$type<AdminRole>().notNull(),
    status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
    failedLogins: integer('failed_logins').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    /**
     * Marked at risk by two other admins (approval admin_risk_flag). While set,
     * trusted devices do not work and every sign-in takes the full checks;
     * cleared the same way (admin_risk_clear).
     */
    riskFlaggedAt: timestamp('risk_flagged_at', { withTimezone: true }),
    riskReason: text('risk_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('admin_users_email_key').on(t.email),
    uniqueIndex('admin_users_telegram_id_key').on(t.telegramId).where(sql`${t.telegramId} is not null`),
    uniqueIndex('admin_users_username_key').on(t.username).where(sql`${t.username} is not null`),
    uniqueIndex('admin_users_telegram_username_key').on(t.telegramUsername).where(sql`${t.telegramUsername} is not null`),
  ],
)

export const adminSessions = pgTable(
  'admin_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => adminUsers.id),
    tokenHash: text('token_hash').notNull(),
    ipHash: text('ip_hash'),
    userAgent: text('user_agent'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** telegram: the bot's Open admin button; browser: desktop sign-in with a code from the bot */
    channel: text('channel', { enum: ['telegram', 'browser'] }).notNull().default('telegram'),
    /** The trusted device that opened it (admin_devices); null = a full sign-in. Revoking the device ends it. */
    deviceId: uuid('device_id'),
    /** How the second step of the sign-in was done: totp, recovery, email, telegram, enrol; null for a trusted device or a session from before 17 Dec */
    secondStep: text('second_step'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('admin_sessions_token_key').on(t.tokenHash), index('admin_sessions_admin_idx').on(t.adminId)],
)

/**
 * The bot's admin login conversation (hidden command -> master password ->
 * username -> password). Kept in the database so it survives restarts and
 * works across API processes. One row per Telegram account.
 */
export const adminLoginFlows = pgTable(
  'admin_login_flows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    telegramId: bigint('telegram_id', { mode: 'number' }).notNull(),
    chatId: bigint('chat_id', { mode: 'number' }).notNull(),
    step: text('step', { enum: ['master', 'username', 'password', 'idle'] }).notNull(),
    username: text('username'),
    /** Wrong master passwords or admin passwords in a row; 5 locks this Telegram account for an hour */
    failedCount: integer('failed_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('admin_login_flows_telegram_key').on(t.telegramId)],
)

/** One-time, 5-minute tickets the bot hands out after a successful command login. */
export const adminTickets = pgTable(
  'admin_tickets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => adminUsers.id),
    telegramId: bigint('telegram_id', { mode: 'number' }).notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('admin_tickets_token_key').on(t.tokenHash)],
)

export const ADMIN_RESET_METHODS = ['telegram', 'email'] as const

/**
 * Admin password reset: a one-time link, 15 minutes, single use. Sent by email
 * (method 'email', telegram_id null) since the web platform; the Telegram form
 * of 15 Dec (the bot sends it to the bound account, the page presents initData
 * from that same account) keeps working while a bot token is configured.
 */
export const adminPasswordResets = pgTable(
  'admin_password_resets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => adminUsers.id),
    /** The bound Telegram account the link was sent to; null for a link sent by email */
    telegramId: bigint('telegram_id', { mode: 'number' }),
    method: text('method', { enum: ADMIN_RESET_METHODS }).notNull().default('telegram'),
    tokenHash: text('token_hash').notNull(),
    ipHash: text('ip_hash'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('admin_password_resets_token_key').on(t.tokenHash), index('admin_password_resets_admin_idx').on(t.adminId, t.createdAt)],
)

/**
 * The master password once a super admin has reset it (one row, id 'master');
 * it replaces ADMIN_MASTER_PASSWORD_HASH from the server's .env, which stays
 * the starting value until then. argon2id, never the password itself.
 */
export const adminMasterSecret = pgTable('admin_master_secret', {
  id: text('id').primaryKey().default('master'),
  passwordHash: text('password_hash').notNull(),
  changedByAdminId: uuid('changed_by_admin_id').references(() => adminUsers.id),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Tamper-evident log of every admin action: each row's hash covers its own
 * content and the previous row's hash, so editing or removing any row breaks
 * the chain from that point on. Insert-only.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    adminId: uuid('admin_id'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    before: jsonb('before'),
    after: jsonb('after'),
    ipHash: text('ip_hash'),
    prevHash: text('prev_hash').notNull(),
    hash: text('hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex('audit_log_seq_key').on(t.seq), index('audit_log_target_idx').on(t.targetType, t.targetId)],
)

export const APPROVAL_ACTIONS = ['rate_base_change', 'balance_adjustment', 'raffle_cancel', 'admin_risk_flag', 'admin_risk_clear', 'sales_options_change', 'voucher_batch_create', 'balance_adjustment_bulk', 'raffle_delete'] as const

/** Maker-checker: a sensitive action runs only when a second admin approves it. */
export const approvals = pgTable(
  'approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    action: text('action', { enum: APPROVAL_ACTIONS }).notNull(),
    payload: jsonb('payload').notNull(),
    reason: text('reason').notNull(),
    status: text('status', { enum: ['pending', 'approved', 'rejected', 'failed'] }).notNull().default('pending'),
    requestedByAdminId: uuid('requested_by_admin_id')
      .notNull()
      .references(() => adminUsers.id),
    decidedByAdminId: uuid('decided_by_admin_id').references(() => adminUsers.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    /** What executing it produced, or why it failed */
    result: jsonb('result'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('approvals_status_idx').on(t.status, t.createdAt)],
)

export const EXPENSE_CATEGORIES = ['prize_purchase', 'delivery', 'marketing', 'fees', 'operations', 'other'] as const

/**
 * Money spent, recorded by finance admins: per raffle (delivery of its prize,
 * its ads) or general (servers, fees). Never deleted: a wrong entry is voided
 * with a reason and stops counting.
 */
export const financeExpenses = pgTable(
  'finance_expenses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    raffleId: uuid('raffle_id').references(() => raffles.id),
    category: text('category', { enum: EXPENSE_CATEGORIES }).notNull(),
    amountNaira: integer('amount_naira').notNull(),
    spentOn: timestamp('spent_on', { withTimezone: true }).notNull(),
    note: text('note').notNull(),
    createdByAdminId: uuid('created_by_admin_id')
      .notNull()
      .references(() => adminUsers.id),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidedByAdminId: uuid('voided_by_admin_id').references(() => adminUsers.id),
    voidReason: text('void_reason'),
    createdAt: createdAt(),
  },
  (t) => [index('finance_expenses_spent_idx').on(t.spentOn), index('finance_expenses_raffle_idx').on(t.raffleId)],
)

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })

/**
 * Images admins upload for raffles, served publicly at GET /v1/media/<id>.
 * Kept in the database so they are in the nightly backup with everything else.
 * The same file uploaded twice is stored once (sha256).
 */
export const media = pgTable(
  'media',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    mime: text('mime').notNull(),
    bytes: bytea('bytes').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    width: integer('width'),
    height: integer('height'),
    sha256: text('sha256').notNull(),
    createdByAdminId: uuid('created_by_admin_id').references(() => adminUsers.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('media_sha256_key').on(t.sha256)],
)

/* ============================================================================
 * Engagement: feature switches, bot messages, offers, streaks, transfers,
 * browser admin sign-in
 * ========================================================================== */

/**
 * The global switch per feature (packages/shared/src/features.ts lists them).
 * No row = the feature's default.
 */
export const featureFlags = pgTable('feature_flags', {
  key: text('key').primaryKey(),
  enabled: boolean('enabled').notNull(),
  updatedByAdminId: uuid('updated_by_admin_id').references(() => adminUsers.id),
  updatedAt: updatedAt(),
})

/**
 * Per-player overrides of a feature switch. Removing one sets cleared_at, so
 * the history of who had what stays; at most one live override per player.
 */
export const featureFlagOverrides = pgTable(
  'feature_flag_overrides',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    flagKey: text('flag_key').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    enabled: boolean('enabled').notNull(),
    note: text('note').notNull(),
    createdByAdminId: uuid('created_by_admin_id').references(() => adminUsers.id),
    clearedAt: timestamp('cleared_at', { withTimezone: true }),
    clearedByAdminId: uuid('cleared_by_admin_id').references(() => adminUsers.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('feature_flag_overrides_live_key').on(t.flagKey, t.userId).where(sql`${t.clearedAt} is null`),
    index('feature_flag_overrides_user_idx').on(t.userId),
  ],
)

export const BROADCAST_KINDS = ['announcement', 'feature', 'raffle_new', 'raffle_cancelled', 'raffle_drawn', 'raffle_soon'] as const

/**
 * How a message reaches a player: the old bot's private chat (legacy players
 * only), the in-app inbox, a text message, or an email.
 */
export const NOTIFICATION_CHANNELS = ['telegram', 'inapp', 'sms', 'email'] as const
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number]

/**
 * One message to many players. Created by an admin (notice, announcement), by
 * turning a feature on, or by a raffle opening. A worker fans it out into
 * notifications in batches (cursor_user_id), so a million players never means
 * one huge transaction.
 */
export const broadcasts = pgTable(
  'broadcasts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: BROADCAST_KINDS }).notNull(),
    title: text('title').notNull().default(''),
    /** Plain text as the admin wrote it (escaped when sent) */
    text: text('text').notNull(),
    openButton: boolean('open_button').notNull().default(true),
    /** BroadcastAudience (admin-schemas); for type 'users', usernames are already resolved to user ids */
    audience: jsonb('audience').notNull(),
    status: text('status', { enum: ['fanning_out', 'sending', 'done', 'cancelled'] }).notNull().default('fanning_out'),
    /** Fan-out progress: users are queued in id order after this one */
    cursorUserId: uuid('cursor_user_id'),
    total: integer('total').notNull().default(0),
    /**
     * The channels an admin ticked: the fan-out writes one notification per
     * ticked channel the player can be reached on. Broadcasts from before the
     * web platform, and system ones until they say otherwise, are Telegram only.
     */
    channels: jsonb('channels').$type<NotificationChannel[]>().notNull().default(['telegram']),
    /** The text message, when 'sms' is among the channels (plain, at most 459 characters = 3 pages) */
    smsText: text('sms_text'),
    /** The subject line, when 'email' is among the channels */
    emailSubject: text('email_subject'),
    /** Telegram only: each message carries that player's own one-time account link ({claim_link} in the text) */
    claimLink: boolean('claim_link').notNull().default(false),
    /** What caused it, e.g. raffle + <id> or feature + <key> */
    refType: text('ref_type'),
    refId: text('ref_id'),
    createdByAdminId: uuid('created_by_admin_id').references(() => adminUsers.id),
    createdAt: createdAt(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [index('broadcasts_status_idx').on(t.status, t.createdAt)],
)

export const NOTIFICATION_KINDS = [
  'reminder',
  'comeback',
  'announcement',
  'feature',
  'raffle_new',
  'raffle_cancelled',
  /** Winners announced: to the raffle's entrants and to players with new-raffle alerts on */
  'raffle_drawn',
  /** A winner's own message */
  'raffle_won',
  /** Before a draw (1 h, 30 min, 5 min): to entrants with their tickets, and "last chance" to everyone else */
  'raffle_soon',
  /** Raffs credited by an admin (an approved or direct balance adjustment) */
  'credit',
  /** Raffs bought on the sales site arrived */
  'purchase',
  'transfer',
  /** To a referrer: someone joined with their link, or one of their referrals topped up */
  'referral',
  'system',
] as const

export interface NotificationButton {
  text: string
  /** Opens the Mini App at this URL */
  webApp?: string
  /** Sent back to the bot as a callback query */
  callbackData?: string
  /** An ordinary link (a one-time account link, a web page): opens in the browser, not as a Mini App */
  url?: string
}

/**
 * The player outbox: one row per message to one player ON ONE CHANNEL. The
 * sender claims pending rows (FOR UPDATE SKIP LOCKED), sends at a pace the
 * channel's provider accepts, and records the outcome. A row on channel 'inapp'
 * is the player's inbox: it is stored already 'sent' and only read_at changes.
 * Never deleted, so the admin can always see what each player was sent and why
 * something failed.
 */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /** Private chat id = the player's Telegram id; null on every channel but 'telegram' */
    telegramId: bigint('telegram_id', { mode: 'number' }),
    channel: text('channel', { enum: NOTIFICATION_CHANNELS }).notNull().default('telegram'),
    /** Where it goes on this channel: the E.164 phone for sms, the address for email; null for telegram and inapp */
    destination: text('destination'),
    kind: text('kind', { enum: NOTIFICATION_KINDS }).notNull(),
    /** Plain text: the inbox heading and the email subject */
    title: text('title'),
    /** Where tapping it leads: an in-app path (/wallet) for the inbox, a full address on sms and email */
    link: text('link'),
    /** Which reminder text (r01..) or template produced it */
    templateKey: text('template_key'),
    /** Telegram HTML, ready to send */
    text: text('text').notNull(),
    /** Inline keyboard rows */
    buttons: jsonb('buttons').$type<NotificationButton[][]>(),
    broadcastId: uuid('broadcast_id').references(() => broadcasts.id),
    /** Makes an enqueue idempotent per player and channel, e.g. raffle_new:<raffleId> */
    dedupeKey: text('dedupe_key'),
    status: text('status', { enum: ['pending', 'sending', 'sent', 'failed', 'skipped'] }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    /** Not sent before this (quiet hours, Telegram's retry_after, backoff) */
    notBefore: timestamp('not_before', { withTimezone: true }).notNull().defaultNow(),
    /** When a sender claimed it; a claim older than a few minutes is taken back */
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    telegramMessageId: bigint('telegram_message_id', { mode: 'number' }),
    /** The SMS or email provider's id for the message, when it gave one */
    providerMessageId: text('provider_message_id'),
    /** SMS only: units the provider charged (pages x recipients = 1 here) */
    units: integer('units'),
    error: text('error'),
    /** Inbox only: when the player opened it */
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('notifications_due_idx').on(t.status, t.notBefore),
    // Each channel's sender claims its own due rows
    index('notifications_channel_due_idx').on(t.channel, t.status, t.notBefore),
    index('notifications_user_idx').on(t.userId, t.createdAt),
    index('notifications_broadcast_idx').on(t.broadcastId, t.status),
    // The same event may go out once per channel (migration 0028 replaced the per-player index)
    uniqueIndex('notifications_dedupe_key').on(t.userId, t.channel, t.dedupeKey).where(sql`${t.dedupeKey} is not null`),
    // GET /v1/inbox: one player's inbox, newest first
    index('notifications_inbox_idx').on(t.userId, t.createdAt, t.id).where(sql`${t.channel} = 'inapp'`),
    // The bell's unread count on every poll
    index('notifications_unread_idx').on(t.userId).where(sql`${t.channel} = 'inapp' and ${t.readAt} is null`),
  ],
)

/**
 * "Come back and get 1 free Raff": offered once per spell away (a spell starts
 * at the last open, spell_started_at), credited on the next open before it expires.
 */
export const comebackOffers = pgTable(
  'comeback_offers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    raffs: integer('raffs').notNull(),
    /** users.last_seen_at when the offer was made: one offer per spell away */
    spellStartedAt: timestamp('spell_started_at', { withTimezone: true }).notNull(),
    offeredAt: timestamp('offered_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    ledgerId: uuid('ledger_id').references(() => ledger.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('comeback_offers_spell_key').on(t.userId, t.spellStartedAt),
    index('comeback_offers_user_idx').on(t.userId, t.offeredAt),
  ],
)

/** One row per Lagos calendar day a player claimed the daily streak bonus. Insert-only. */
export const dailyCheckins = pgTable(
  'daily_checkins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /** Lagos calendar day, YYYY-MM-DD */
    day: date('day', { mode: 'string' }).notNull(),
    /** Streak length including this day */
    streak: integer('streak').notNull(),
    raffs: integer('raffs').notNull(),
    ledgerId: uuid('ledger_id').references(() => ledger.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('daily_checkins_user_day_key').on(t.userId, t.day)],
)

/** Raffs sent from one player to another (feature raffs_transfer). Insert-only. */
export const raffsTransfers = pgTable(
  'raffs_transfers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fromUserId: uuid('from_user_id')
      .notNull()
      .references(() => users.id),
    toUserId: uuid('to_user_id')
      .notNull()
      .references(() => users.id),
    raffs: integer('raffs').notNull(),
    note: text('note').notNull().default(''),
    idempotencyKey: uuid('idempotency_key').notNull(),
    outLedgerId: uuid('out_ledger_id')
      .notNull()
      .references(() => ledger.id),
    inLedgerId: uuid('in_ledger_id')
      .notNull()
      .references(() => ledger.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('raffs_transfers_idempotency_key').on(t.fromUserId, t.idempotencyKey),
    index('raffs_transfers_from_idx').on(t.fromUserId, t.createdAt),
    index('raffs_transfers_to_idx').on(t.toUserId, t.createdAt),
  ],
)

/**
 * Browser (desktop) admin sign-in: after the master password, username and
 * password are accepted, a 6-digit code goes to the admin's bound Telegram
 * account through the bot. Five wrong codes or five minutes end the challenge.
 */
/**
 * Trusted devices (decision of 19 Oct): the full sign-in (master password,
 * username, password, and the bot's code or ticket) is needed on a device
 * the first time only. It then registers the device, which holds a random
 * secret (sha256 stored here). From then on:
 *   telegram: the bound Telegram account opening the Mini App on that device
 *             signs in with one tap (initData + device secret);
 *   browser:  the device secret plus the admin's own password.
 * Revoked by the admin (Settings), by a password reset, and all at once when
 * two admins mark the account at risk.
 */
export const adminDevices = pgTable(
  'admin_devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => adminUsers.id),
    channel: text('channel', { enum: ['telegram', 'browser'] }).notNull(),
    secretHash: text('secret_hash').notNull(),
    /** What the admin sees in the device list, e.g. "Telegram (ios)" or a browser name */
    label: text('label').notNull(),
    userAgent: text('user_agent'),
    ipHash: text('ip_hash'),
    /** Wrong admin passwords in a row on this browser device; 5 revoke it */
    failedCount: integer('failed_count').notNull().default(0),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('admin_devices_secret_key').on(t.secretHash), index('admin_devices_admin_idx').on(t.adminId, t.createdAt)],
)

/**
 * Draw reminders already sent: one row per raffle, stage (minutes before the
 * draw: 60, 30, 5) and deadline, so each goes out once, and moving a deadline
 * arms them again. Written in the transaction that queues the messages.
 */
export const raffleReminders = pgTable(
  'raffle_reminders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    raffleId: uuid('raffle_id')
      .notNull()
      .references(() => raffles.id),
    stage: integer('stage').notNull(),
    deadline: timestamp('deadline', { withTimezone: true }).notNull(),
    /** Entrants messaged directly; null for a stage passed over (a closer one was sent instead) */
    entrantsTold: integer('entrants_told'),
    /** The "last chance" broadcast to everyone else, if one went out */
    broadcastId: uuid('broadcast_id').references(() => broadcasts.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('raffle_reminders_once_key').on(t.raffleId, t.stage, t.deadline)],
)

/** How the second step of an admin sign-in is done (spec 4.1), strongest first */
export const ADMIN_SECOND_STEPS = ['totp', 'email', 'telegram', 'enrol'] as const
export type AdminSecondStep = (typeof ADMIN_SECOND_STEPS)[number]

export const adminWebLogins = pgTable(
  'admin_web_logins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => adminUsers.id),
    /** sha256 of challenge id + code, for a code sent by email or Telegram; null for 'totp' and 'enrol' (the authenticator makes the code) */
    codeHash: text('code_hash'),
    method: text('method', { enum: ADMIN_SECOND_STEPS }).notNull().default('telegram'),
    /** 'enrol' only: the authenticator secret offered with this challenge (AES-256-GCM); it becomes the admin's on a right code */
    enrolSecretEnc: text('enrol_secret_enc'),
    /** Where the code went, already masked, for the "sent to" line */
    sentTo: text('sent_to'),
    ipHash: text('ip_hash'),
    userAgent: text('user_agent'),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('admin_web_logins_admin_idx').on(t.adminId, t.createdAt)],
)

export type NotificationRow = typeof notifications.$inferSelect
export type BroadcastRow = typeof broadcasts.$inferSelect
export type RaffleRow = typeof raffles.$inferSelect
export type RafflePrizeRow = typeof rafflePrizes.$inferSelect
export type EntryRow = typeof entries.$inferSelect
export type LedgerRow = typeof ledger.$inferSelect
export type VoucherBatchRow = typeof voucherBatches.$inferSelect
export type VoucherRow = typeof vouchers.$inferSelect
export type PurchaseRow = typeof purchases.$inferSelect
export type AdminUserRow = typeof adminUsers.$inferSelect
export type AdminDeviceRow = typeof adminDevices.$inferSelect
export type PlayerTagRow = typeof playerTags.$inferSelect
export type EntryRuleRow = typeof entryRules.$inferSelect

/**
 * Analytics (owner, 12 Dec): one row per player per Lagos day they used the app.
 * visits = separate visits that day (a gap of 30 minutes or more starts a new one);
 * pings = 5-minute stretches of use (the activity touch in http/middleware.ts);
 * events = in-app actions sent that day (capped, so a client cannot flood player_events).
 */
export const playerDays = pgTable(
  'player_days',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    day: date('day', { mode: 'string' }).notNull(),
    visits: integer('visits').notNull().default(1),
    pings: integer('pings').notNull().default(1),
    events: integer('events').notNull().default(0),
    firstAt: timestamp('first_at', { withTimezone: true }).notNull().defaultNow(),
    lastAt: timestamp('last_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] }), index('player_days_day_idx').on(t.day)],
)

/**
 * Analytics: what players do in the app. 'open' is written by the server when a visit
 * starts; the rest come from the app (POST /v1/events). Times are the server's.
 */
export const playerEvents = pgTable(
  'player_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    kind: text('kind').$type<PlayerEventKind>().notNull(),
    /** A raffle, for raffle_view and enter_open */
    refId: uuid('ref_id'),
    /** Where it happened: the screen, or which button */
    source: text('source'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('player_events_at_idx').on(t.at), index('player_events_kind_ref_idx').on(t.kind, t.refId), index('player_events_user_idx').on(t.userId)],
)

/* ============================================================================
 * The web platform (migration 0028, decision of 17 Dec 2026): accounts by
 * phone or email, in-app payments, multi-channel messaging, provider keys,
 * admin alerts, editable roles, the Books. docs/WEB-APP-SCHEMA.md is the
 * reference for every table below.
 * ========================================================================== */

/** What a one-time code is for. 'admin_email' belongs to an admin (admin_id), the rest to a player. */
export const AUTH_CHALLENGE_PURPOSES = ['signup', 'claim', 'claim_contact', 'reset', 'contact', 'admin_email'] as const
export type AuthChallengePurpose = (typeof AUTH_CHALLENGE_PURPOSES)[number]

/** A one-time code goes by text message or by email, never through the bot */
export const CODE_CHANNELS = ['sms', 'email'] as const
export type CodeChannel = (typeof CODE_CHANNELS)[number]

/**
 * What a challenge carries until its code is typed back. Set to null the
 * moment the challenge is used or found expired, so a password hash never
 * outlives the ten minutes it is needed for.
 */
export interface AuthChallengePayload {
  /** argon2id of the password chosen at sign-up, claim or first password */
  passwordHash?: string
  fullName?: string
  /** The referral code the person arrived with */
  ref?: string | null
  /** account_claim_tokens.id, for a claim that had to verify a contact first */
  claimTokenId?: string
  [key: string]: unknown
}

/**
 * One-time codes (spec 1.3 and 8.1.7): 6 digits, 10 minutes, 5 wrong tries,
 * at most 3 sends. A row is written for EVERY start request, also when nothing
 * can verify (code_hash null), so limits, resend and timing look the same
 * whether or not the identifier is known.
 */
export const authChallenges = pgTable(
  'auth_challenges',
  {
    /** The challengeId the client holds */
    id: uuid('id').primaryKey().defaultRandom(),
    purpose: text('purpose', { enum: AUTH_CHALLENGE_PURPOSES }).notNull(),
    channel: text('channel', { enum: CODE_CHANNELS }).notNull(),
    /** E.164 phone or lower-case email the code went to */
    destination: text('destination').notNull(),
    /** The account concerned, when there is one: always for 'contact', 'claim' and 'claim_contact'; for 'reset' when the identifier is known */
    userId: uuid('user_id').references(() => users.id),
    /** 'admin_email' only: the admin changing their own address */
    adminId: uuid('admin_id').references(() => adminUsers.id),
    /** sha256("<id>:<code>"); null = no code will ever verify this challenge */
    codeHash: text('code_hash'),
    payload: jsonb('payload').$type<AuthChallengePayload>(),
    /** Wrong or right tries so far; raised BEFORE the comparison, 5 end the challenge */
    attempts: integer('attempts').notNull().default(0),
    /** Messages sent for this challenge (the first and every resend); at most 3 */
    sendCount: integer('send_count').notNull().default(1),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }).notNull().defaultNow(),
    /** The destination was on an account when the challenge was made: which daily SMS cap it draws on (spec 8.1.8) */
    destinationKnown: boolean('destination_known').notNull().default(false),
    ipHash: text('ip_hash'),
    userAgent: text('user_agent'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    /** Set in the transaction that creates the account, sets the password or saves the contact */
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('auth_challenges_destination_idx').on(t.destination, t.createdAt),
    index('auth_challenges_ip_idx').on(t.ipHash, t.createdAt),
    index('auth_challenges_user_idx').on(t.userId, t.createdAt),
    index('auth_challenges_channel_idx').on(t.channel, t.createdAt),
  ],
)

export const CLAIM_TOKEN_SOURCES = ['bot', 'broadcast', 'admin'] as const

/**
 * One-time account links for people who joined on Telegram
 * (https://<app>/claim#t=<token>, spec 1.5 and 8.1.13): 14 days, one use, only
 * the sha256 stored. The token itself exists only in the message that carries
 * it: never in notifications.text, the audit log or outbound_messages.
 * Live = used_at, voided_at both null and not expired. Marked used in the
 * transaction that sets the password, never when the link is only looked at.
 */
export const accountClaimTokens = pgTable(
  'account_claim_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    tokenHash: text('token_hash').notNull(),
    source: text('source', { enum: CLAIM_TOKEN_SOURCES }).notNull(),
    /** The Telegram notification whose send minted it; a retry of that row voids this token and mints another */
    notificationId: uuid('notification_id'),
    /** 'admin' only: who asked for the link (POST /admin/v1/users/:id/claim-link) */
    createdByAdminId: uuid('created_by_admin_id').references(() => adminUsers.id),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    /** Replaced by a newer link before it was used */
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('account_claim_tokens_token_key').on(t.tokenHash),
    index('account_claim_tokens_user_idx').on(t.userId, t.createdAt),
    index('account_claim_tokens_notification_idx').on(t.notificationId).where(sql`${t.notificationId} is not null`),
  ],
)

export const OUTBOUND_CHANNELS = ['sms', 'email', 'telegram'] as const
export type OutboundChannel = (typeof OUTBOUND_CHANNELS)[number]
export const OUTBOUND_STATUSES = ['pending', 'sending', 'sent', 'failed', 'skipped'] as const

/**
 * Every message sent OUTSIDE the player outbox (spec 3.1): one-time codes,
 * notices about a changed contact, admin sign-in codes and reset links, test
 * sends, admin alerts. Two uses of one table:
 *   a record   written after a direct send (lib/outbound.ts sendDirect), with
 *              status 'sent' or 'failed'. Codes and one-time links are masked
 *              in body before the row is written.
 *   a queue    written 'pending' (admin alerts) and sent by the messaging
 *              worker, which claims rows the way the player outbox does.
 * Never deleted.
 */
export const outboundMessages = pgTable(
  'outbound_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    channel: text('channel', { enum: OUTBOUND_CHANNELS }).notNull(),
    /** Why it was sent: auth_code, contact_notice, admin_code, admin_reset, admin_alert, test, ... (OUTBOUND_PURPOSES in @raffwin/shared/messaging) */
    purpose: text('purpose').notNull(),
    /** E.164 phone, email address, or the Telegram id as text */
    destination: text('destination').notNull(),
    toName: text('to_name'),
    /** Email only */
    subject: text('subject'),
    /** Plain text. For a record: what was sent, with code digits and one-time links masked. For a queued row: what to send. */
    body: text('body').notNull(),
    /** Extras a queued row needs to be rendered, e.g. { link, linkLabel } */
    meta: jsonb('meta').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status', { enum: OUTBOUND_STATUSES }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    notBefore: timestamp('not_before', { withTimezone: true }).notNull().defaultNow(),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    providerMessageId: text('provider_message_id'),
    /** SMS only: units charged */
    units: integer('units'),
    /** ProviderError.kind of the last failure */
    errorKind: text('error_kind'),
    error: text('error'),
    /** The player it concerns, if any (no foreign key: Delete player clears these rows by this id) */
    userId: uuid('user_id'),
    /** The admin it went to, if any */
    adminId: uuid('admin_id'),
    /** The admin_alerts row it delivers, if any */
    alertId: uuid('alert_id'),
    /** What it belongs to, e.g. auth_challenge + <id> */
    refType: text('ref_type'),
    refId: text('ref_id'),
    /** Makes a queued row idempotent per channel, e.g. alert:<alertId>:<adminId> */
    dedupeKey: text('dedupe_key'),
    createdAt: createdAt(),
  },
  (t) => [
    index('outbound_messages_due_idx').on(t.status, t.notBefore),
    index('outbound_messages_created_idx').on(t.createdAt),
    index('outbound_messages_purpose_idx').on(t.purpose, t.createdAt),
    index('outbound_messages_user_idx').on(t.userId).where(sql`${t.userId} is not null`),
    index('outbound_messages_alert_idx').on(t.alertId).where(sql`${t.alertId} is not null`),
    uniqueIndex('outbound_messages_dedupe_key').on(t.channel, t.dedupeKey).where(sql`${t.dedupeKey} is not null`),
  ],
)

export const INTEGRATION_KEYS = ['paystack', 'termii', 'zeptomail'] as const
export type IntegrationKey = (typeof INTEGRATION_KEYS)[number]

/**
 * Provider settings a super admin enters in Settings > Integrations (spec 3.2).
 * One row per provider, seeded by migration 0028. Secrets are one JSON object
 * { name: value } sealed with AES-256-GCM (lib/admin-crypto.ts, ADMIN_DATA_KEY);
 * secret_hints keeps the last 4 characters of each for the "Set, ends in 4f2a"
 * line. No route, log line or audit row ever carries a secret.
 * Read and written only through services/integrations.ts.
 */
export const integrations = pgTable('integrations', {
  key: text('key', { enum: INTEGRATION_KEYS }).primaryKey(),
  /** Not secret: base URLs, sender ids, from address, public key */
  config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
  secretsEnc: text('secrets_enc'),
  secretHints: jsonb('secret_hints').$type<Record<string, string>>().notNull().default({}),
  enabled: boolean('enabled').notNull().default(false),
  /** The last press of "Send test" */
  lastTestAt: timestamp('last_test_at', { withTimezone: true }),
  lastTestOk: boolean('last_test_ok'),
  lastTestMessage: text('last_test_message'),
  /** Sends that failed in a row; 5 raise an admin alert, a success sets it back to 0 */
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  lastFailureAt: timestamp('last_failure_at', { withTimezone: true }),
  lastFailureMessage: text('last_failure_message'),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  updatedByAdminId: uuid('updated_by_admin_id').references(() => adminUsers.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const ALERT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number]

/**
 * Things an admin must look at (spec 3.7 and 8.3.6): flagged, refunded or
 * disputed payments, a payment with no order, the daily SMS cap, a provider
 * that keeps failing, a provider key that cannot be read, at-risk decisions.
 * Shown at the top of the admin Overview until acknowledged with a note, and
 * delivered to admins whose role holds alerts.receive (services/admin-alerts.ts).
 * Never deleted.
 */
export const adminAlerts = pgTable(
  'admin_alerts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Short machine name, e.g. payment_flagged (ADMIN_ALERT_KINDS in @raffwin/shared/admin-web) */
    kind: text('kind').notNull(),
    severity: text('severity', { enum: ALERT_SEVERITIES }).notNull(),
    title: text('title').notNull(),
    /** Plain text, no secrets: it is emailed as written */
    body: text('body').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    /** Raise-once key, e.g. sms_daily_cap:2026-12-17 or payment_refunded:<orderId> */
    dedupeKey: text('dedupe_key'),
    /** When the email and Telegram deliveries were queued in outbound_messages; null = still to queue (always after the raising transaction committed) */
    deliveriesQueuedAt: timestamp('deliveries_queued_at', { withTimezone: true }),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    acknowledgedByAdminId: uuid('acknowledged_by_admin_id').references(() => adminUsers.id),
    ackNote: text('ack_note'),
    createdAt: createdAt(),
  },
  (t) => [
    index('admin_alerts_open_idx').on(t.createdAt).where(sql`${t.acknowledgedAt} is null`),
    index('admin_alerts_created_idx').on(t.createdAt),
    index('admin_alerts_unqueued_idx').on(t.createdAt).where(sql`${t.deliveriesQueuedAt} is null`),
    uniqueIndex('admin_alerts_dedupe_key').on(t.dedupeKey).where(sql`${t.dedupeKey} is not null`),
  ],
)

/**
 * pending            committed before Paystack is called; waiting for the payment
 * paid               settled: one purchases row, one ledger credit
 * flagged            money arrived but was not credited (flag_reason); an admin resolves it
 * resolved_credited  an admin credited a flagged order (at that hour's rate, no bonus)
 * resolved_refunded  an admin recorded that it was refunded outside
 * failed             Paystack's initialize call failed; no payment page was ever shown
 * abandoned          24 hours without a payment
 */
export const PAYMENT_ORDER_STATUSES = ['pending', 'paid', 'flagged', 'resolved_credited', 'resolved_refunded', 'failed', 'abandoned'] as const
export type PaymentOrderStatus = (typeof PAYMENT_ORDER_STATUSES)[number]
export const PAYMENT_METHODS = ['transfer', 'card', 'other'] as const
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]
export const PAYMENT_RESOLUTIONS = ['credit', 'refunded'] as const

/**
 * A top-up started inside the app (spec section 2 and 8.2). The row is the
 * quote: rate, price, base and bonus are fixed here at creation and never
 * recomputed. The only code that turns it into Raffs is settle (services/topup),
 * under this row's lock. Never deleted.
 */
export const paymentOrders = pgTable(
  'payment_orders',
  {
    /** Also purchases.quote_id of the purchase it becomes */
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    /**
     * RAFF-<32 upper-case hex>: ours on the shared Paystack account. Orders made
     * before migration 0029 carry rw_<32 lower-case hex>, never made again; the
     * CHECK payment_orders_reference (migration 0029) takes exactly these two.
     * Sent to initialize exactly once.
     */
    reference: text('reference').notNull(),
    /** One per press of Pay; a repeat with the same values returns the same order */
    idempotencyKey: uuid('idempotency_key').notNull(),
    method: text('method', { enum: PAYMENT_METHODS }).notNull(),
    nairaKobo: integer('naira_kobo').notNull(),
    rateId: uuid('rate_id')
      .notNull()
      .references(() => rateQuotes.id),
    nairaPerRaffKobo: integer('naira_per_raff_kobo').notNull(),
    baseRaffs: integer('base_raffs').notNull(),
    bonusRaffs: integer('bonus_raffs').notNull(),
    /** The package's percent the bonus came from; 0 for another amount */
    bonusPercent: integer('bonus_percent').notNull().default(0),
    packageLabel: text('package_label'),
    status: text('status', { enum: PAYMENT_ORDER_STATUSES }).notNull().default('pending'),
    /** The email given to Paystack: the player's verified one, else u<user id>@pay.<app host> */
    paystackEmail: text('paystack_email').notNull(),
    /** From initialize; null until it answered (and for ever on a 'failed' order) */
    authorizationUrl: text('authorization_url'),
    accessCode: text('access_code'),
    initializedAt: timestamp('initialized_at', { withTimezone: true }),
    /** Why initialize failed (the ProviderError kind and message, never a key or URL) */
    initError: text('init_error'),
    /** created_at + 2 h: a payment Paystack dates later than this is flagged late_payment, not credited */
    creditUntil: timestamp('credit_until', { withTimezone: true }).notNull(),
    /** The last verify call for this order (status poll at most every 5 s; the reconcile loop takes the oldest first) */
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    checkCount: integer('check_count').notNull().default(0),
    /** What the last verify said, e.g. success, abandoned, failed (it never changes the order by itself unless success) */
    lastVerifyStatus: text('last_verify_status'),

    /* What Paystack reported when the money was seen (verify) ----------------- */
    paystackId: bigint('paystack_id', { mode: 'number' }),
    /** card, bank_transfer, ussd ... */
    paystackChannel: text('paystack_channel'),
    /** 'live' or 'test'; production credits 'live' only */
    paystackDomain: text('paystack_domain'),
    paidKobo: integer('paid_kobo'),
    paidCurrency: text('paid_currency'),
    /** Paystack's fee for the payment, absorbed by Raffle Win; for Finance */
    feesKobo: integer('fees_kobo'),
    /** Paystack's paid_at */
    paidAt: timestamp('paid_at', { withTimezone: true }),

    /* Outcome ------------------------------------------------------------------ */
    /** The purchases row, once 'paid' or 'resolved_credited' */
    purchaseId: uuid('purchase_id').references(() => purchases.id),
    /** Raffs actually credited: base + bonus when settled, the admin's figure when resolved */
    creditedRaffs: integer('credited_raffs'),
    creditedAt: timestamp('credited_at', { withTimezone: true }),
    /** What settled it: webhook, status (the player's poll), reconcile, admin */
    settledVia: text('settled_via'),
    /** late_payment, amount_mismatch, test_payment, account_suspended, details_mismatch (PAYMENT_FLAG_REASONS in @raffwin/shared/topup) */
    flagReason: text('flag_reason'),
    flagDetail: text('flag_detail'),
    flaggedAt: timestamp('flagged_at', { withTimezone: true }),
    resolution: text('resolution', { enum: PAYMENT_RESOLUTIONS }),
    resolveReason: text('resolve_reason'),
    resolvedByAdminId: uuid('resolved_by_admin_id').references(() => adminUsers.id),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    /** Paystack told us of a refund or a dispute (webhook); no Raffs are taken back automatically */
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    disputedAt: timestamp('disputed_at', { withTimezone: true }),
    ipHash: text('ip_hash'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('payment_orders_reference_key').on(t.reference),
    uniqueIndex('payment_orders_idempotency_key').on(t.userId, t.idempotencyKey),
    index('payment_orders_user_idx').on(t.userId, t.createdAt),
    index('payment_orders_status_idx').on(t.status, t.createdAt),
    // The reconcile loop: pending orders, oldest check first
    index('payment_orders_reconcile_idx').on(t.lastCheckedAt).where(sql`${t.status} = 'pending'`),
    // One purchase, one order
    uniqueIndex('payment_orders_purchase_key').on(t.purchaseId).where(sql`${t.purchaseId} is not null`),
  ],
)

/**
 * Paystack webhook events for our references (RAFF-..., or rw_... for an
 * order made before that prefix), stored once each
 * (payload_hash). Events for anybody else's reference on the shared account
 * are answered 200 and never stored. Insert-only.
 */
export const paymentEvents = pgTable(
  'payment_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: text('provider').notNull().default('paystack'),
    /** charge.success, refund.processed, charge.dispute.create ... */
    event: text('event').notNull(),
    reference: text('reference').notNull(),
    /** The order with that reference, when there is one (none = alert unmatched_payment) */
    orderId: uuid('order_id').references(() => paymentOrders.id),
    /** sha256 of the raw body: a redelivery is not stored twice */
    payloadHash: text('payload_hash').notNull(),
    payload: jsonb('payload').notNull(),
    ipHash: text('ip_hash'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('payment_events_payload_hash_key').on(t.payloadHash),
    index('payment_events_reference_idx').on(t.reference, t.receivedAt),
    index('payment_events_order_idx').on(t.orderId).where(sql`${t.orderId} is not null`),
  ],
)

/**
 * Admin roles (spec 4.2): which permissions a role holds. Seeded by migration
 * 0028 with the five built-in roles. 'super_admin' is the system role: code
 * treats it as holding every permission whatever this row says, and it cannot
 * be edited, renamed or archived. Archived, never deleted.
 */
export const adminRoles = pgTable(
  'admin_roles',
  {
    /** Slug of the name at creation; what admin_users.role holds. Never changes. */
    key: text('key').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** Permission keys; anything not in the code's catalogue is ignored when read */
    permissions: jsonb('permissions').$type<string[]>().notNull().default([]),
    isSystem: boolean('is_system').notNull().default(false),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdByAdminId: uuid('created_by_admin_id').references(() => adminUsers.id),
    updatedByAdminId: uuid('updated_by_admin_id').references(() => adminUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('admin_roles_name_key').on(sql`lower(${t.name})`)],
)

/**
 * The ten single-use recovery codes issued when an admin confirms an
 * authenticator (spec 4.1). Only sha256 hashes. One is spent with
 *   UPDATE ... SET used_at WHERE admin_id AND code_hash AND used_at IS NULL AND voided_at IS NULL RETURNING
 * A new enrolment or admin:reset-2fa voids the old set; rows are never deleted.
 */
export const adminRecoveryCodes = pgTable(
  'admin_recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => adminUsers.id),
    codeHash: text('code_hash').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('admin_recovery_codes_code_key').on(t.adminId, t.codeHash), index('admin_recovery_codes_admin_idx').on(t.adminId)],
)

export const BOOK_ACCOUNT_KINDS = ['bank', 'cash', 'wallet', 'processor', 'other'] as const
export const BOOK_DIRECTIONS = ['in', 'out'] as const

/**
 * The Books (spec 4.3 and 8.4.7): money received or spent OUTSIDE Raffle Win.
 * An account is a bank account, a cash box, a crypto wallet, the Paystack
 * balance. Balance = opening + in - out over entries that are not voided.
 * Archived, never deleted; never cleared by any data reset.
 */
export const bookAccounts = pgTable(
  'book_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    kind: text('kind', { enum: BOOK_ACCOUNT_KINDS }).notNull(),
    currency: text('currency').notNull().default('NGN'),
    /** May change only while the account has no entries */
    openingBalanceKobo: bigint('opening_balance_kobo', { mode: 'number' }).notNull().default(0),
    note: text('note').notNull().default(''),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdByAdminId: uuid('created_by_admin_id').references(() => adminUsers.id),
    updatedByAdminId: uuid('updated_by_admin_id').references(() => adminUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('book_accounts_name_key').on(sql`lower(${t.name})`).where(sql`${t.archivedAt} is null`)],
)

/**
 * One movement on a book account. Never edited or deleted: a mistake is voided
 * with a reason and entered again. The trigger book_entries_void_only refuses
 * every DELETE and every UPDATE except the one that sets the three void
 * columns, once, from null. A transfer is two entries (out of one account,
 * into another) sharing transfer_group_id, written and voided together.
 */
export const bookEntries = pgTable(
  'book_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => bookAccounts.id),
    direction: text('direction', { enum: BOOK_DIRECTIONS }).notNull(),
    /** bigint: sums are read with Number(), never cast to int */
    amountKobo: bigint('amount_kobo', { mode: 'number' }).notNull(),
    /** BOOK_CATEGORIES in @raffwin/shared/admin-web; validated in code, not by the database */
    category: text('category').notNull(),
    /** Lagos calendar day the money moved, YYYY-MM-DD; never in the future */
    occurredOn: date('occurred_on', { mode: 'string' }).notNull(),
    counterparty: text('counterparty'),
    note: text('note').notNull(),
    /** The bank's or the processor's reference */
    reference: text('reference'),
    /** The raffle it was for. Deliberately NO foreign key: a raffle may be deleted by a reset, the books never are. */
    raffleId: uuid('raffle_id'),
    transferGroupId: uuid('transfer_group_id'),
    /** One per press of Save. A transfer's second leg uses derivedUuid(key) (lib/crypto.ts). */
    idempotencyKey: uuid('idempotency_key').notNull(),
    createdByAdminId: uuid('created_by_admin_id')
      .notNull()
      .references(() => adminUsers.id),
    createdAt: createdAt(),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidedByAdminId: uuid('voided_by_admin_id').references(() => adminUsers.id),
    voidReason: text('void_reason'),
  },
  (t) => [
    uniqueIndex('book_entries_idempotency_key').on(t.createdByAdminId, t.idempotencyKey),
    index('book_entries_account_idx').on(t.accountId, t.occurredOn, t.createdAt),
    index('book_entries_occurred_idx').on(t.occurredOn, t.createdAt),
    index('book_entries_transfer_idx').on(t.transferGroupId).where(sql`${t.transferGroupId} is not null`),
  ],
)

export type AuthChallengeRow = typeof authChallenges.$inferSelect
export type AccountClaimTokenRow = typeof accountClaimTokens.$inferSelect
export type OutboundMessageRow = typeof outboundMessages.$inferSelect
export type IntegrationRow = typeof integrations.$inferSelect
export type AdminAlertRow = typeof adminAlerts.$inferSelect
export type PaymentOrderRow = typeof paymentOrders.$inferSelect
export type PaymentEventRow = typeof paymentEvents.$inferSelect
export type AdminRoleRow = typeof adminRoles.$inferSelect
export type AdminRecoveryCodeRow = typeof adminRecoveryCodes.$inferSelect
export type BookAccountRow = typeof bookAccounts.$inferSelect
export type BookEntryRow = typeof bookEntries.$inferSelect
