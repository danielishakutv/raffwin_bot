/**
 * Admin API request bodies, shared with the admin dashboard so its forms
 * validate exactly like the server. Import from '@raffwin/shared/admin-schemas'.
 */
import { z } from 'zod'
import { TAG_COLORS } from './audience'
import { CONDITION_KINDS, CONDITIONS, RULE_PURPOSES } from './entry-rules'
import { FALLBACKS, GUARD_MODES } from './guard'
import { IMAGE_BACKDROPS, IMAGE_FITS, IMAGE_PADDING_MAX, IMAGE_SIZES, IMAGE_ZOOM_MAX, MAX_RAFFLE_IMAGES } from './image-style'
import { MAX_PRIZES, ordinal } from './prizes'
import { BROADCAST_CHANNELS, MARKETING_KINDS, ROUTABLE_KINDS } from './messaging'
import { SMS_MAX_CHARS } from './sms'

export const RAFFLE_KINDS = ['phone', 'laptop', 'tv', 'earbuds', 'powerbank', 'voucher', 'console'] as const

/**
 * Raffle photos are always uploads stored on the API, served at /v1/media/<uuid>
 * and never larger than MEDIA_MAX_BYTES. A photo from a link is fetched through
 * the API (POST /admin/v1/media/fetch), shrunk in the app and uploaded like any other.
 */
export const MEDIA_PATH = /^\/v1\/media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const imageUrl = z.string().trim().regex(MEDIA_PATH, 'Upload the photo (or import it from a link) so it is stored and kept small')

export const MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const
/** Hard limit on a stored raffle photo; the app shrinks photos to fit */
export const MEDIA_MAX_BYTES = 500_000
/** Largest original the API will fetch from a link for the app to shrink */
export const MEDIA_FETCH_MAX_BYTES = 15_000_000

export const mediaFetchBody = z.object({
  url: z.string().trim().max(1000).regex(/^https:\/\/[^\s"'<>]+$/i, 'Use a full address that starts with https://'),
})

/** How the photo is shown (see image-style.ts); null = the default */
export const imageStyleSchema = z.object({
  fit: z.enum(IMAGE_FITS),
  zoom: z.number().min(1).max(IMAGE_ZOOM_MAX),
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
  padding: z.number().min(0).max(IMAGE_PADDING_MAX),
  backdrop: z.enum(IMAGE_BACKDROPS),
  frame: z.boolean(),
  size: z.enum(IMAGE_SIZES),
})

const prize = z.object({
  position: z.number().int().min(1).max(MAX_PRIZES),
  prizeItem: z.string().trim().min(2).max(120),
  prizeType: z.enum(['physical', 'raffs_credit']),
  raffsValue: z.number().int().min(0).max(10_000_000).default(0),
  /** What the prize costs to buy, in Naira (physical prizes), for the finance report */
  costNaira: z.number().int().min(0).max(1_000_000_000).default(0),
})

export const raffleBody = z
  .object({
    prizeName: z.string().trim().min(2).max(80),
    model: z.string().trim().max(80).default(''),
    category: z.string().trim().min(2).max(40),
    kind: z.enum(RAFFLE_KINDS),
    hue: z.number().int().min(0).max(360).default(260),
    /**
     * Prize photo: the path an upload returned (/v1/media/<id>).
     * Null shows the drawn illustration for the kind.
     */
    imageUrl: imageUrl.nullable().default(null),
    /** Crop, position, spacing and look of the photo; null = the default (whole photo, never cut) */
    imageStyle: imageStyleSchema.nullable().default(null),
    /**
     * Every photo of the prize, cover first; players swipe through them on the card.
     * When given, the first one also becomes imageUrl and imageStyle.
     */
    /** Who may enter: empty include = everyone; exclude always wins */
    audience: z
      .object({
        include: z.array(z.string().uuid()).max(20).default([]),
        exclude: z.array(z.string().uuid()).max(20).default([]),
        /** Entry rules: every one must be met */
        rules: z.array(z.string().uuid()).max(10).default([]),
        /** Winner rules: every one met at the draw, or the ticket is passed over */
        winRules: z.array(z.string().uuid()).max(10).default([]),
      })
      .default({ include: [], exclude: [], rules: [], winRules: [] }),
    images: z
      .array(z.object({ url: imageUrl, style: imageStyleSchema.nullable().default(null) }))
      .max(MAX_RAFFLE_IMAGES, `At most ${MAX_RAFFLE_IMAGES} photos`)
      .default([]),
    marketPriceNaira: z.number().int().min(0).max(1_000_000_000),
    entryPriceRaffs: z.number().int().min(1).max(1_000_000),
    entriesTarget: z.number().int().min(1).max(1_000_000),
    deadline: z.string().datetime({ offset: true }),
    description: z.string().trim().max(2000).default(''),
    rules: z.array(z.string().trim().min(1).max(300)).max(20).default([]),
    prizes: z.array(prize).min(1, 'A raffle needs at least one prize').max(MAX_PRIZES, `At most ${MAX_PRIZES} prizes`),
    /**
     * The money guard (10 Dec). sell_out: drawn a few minutes after every
     * entry on sale is sold. dated: drawn at the deadline if `threshold`
     * entries were sold. Below that at the deadline: `fallback`.
     * Locked once the raffle opens.
     */
    mode: z.enum(GUARD_MODES).default('dated'),
    /** dated only: entries that unlock the prizes; null = the guard's target */
    threshold: z.number().int().min(1).max(1_000_000).nullable().default(null),
    fallback: z.enum(FALLBACKS).default('refund'),
    /** Delivery budget per physical prize, in naira */
    deliveryNaira: z.number().int().min(0).max(1_000_000).default(0),
  })
  .superRefine((v, ctx) => {
    if (v.mode === 'dated' && v.threshold !== null && v.threshold > v.entriesTarget) {
      ctx.addIssue({ code: 'custom', path: ['threshold'], message: `Put at least ${v.threshold} entries on sale, or lower the entries that unlock the prizes` })
    }
    const positions = v.prizes.map((p) => p.position).sort((a, b) => a - b)
    if (positions.some((p, i) => p !== i + 1)) {
      ctx.addIssue({ code: 'custom', path: ['prizes'], message: `Prizes must be numbered 1 to ${v.prizes.length} with no gaps` })
    }
    if (v.entriesTarget < v.prizes.length) {
      ctx.addIssue({ code: 'custom', path: ['entriesTarget'], message: `Sell at least ${v.prizes.length} entries: one ticket wins one prize` })
    }
    v.prizes.forEach((p, i) => {
      if (p.prizeType === 'raffs_credit' && p.raffsValue <= 0) {
        ctx.addIssue({ code: 'custom', path: ['prizes', i, 'raffsValue'], message: `The ${ordinal(p.position)} prize is Raffs, so it needs a Raffs value` })
      }
    })
  })

export const reasonBody = z.object({
  reason: z.string().trim().min(5, 'Say why, in a few words').max(500),
})

/** Publish; promo = go ahead below the guard's target as a promotion (super admin), with why */
export const openRaffleBody = z.object({ promo: z.object({ reason: z.string().trim().min(3, 'Say why (3 letters or more)').max(300) }).nullable().default(null) })

export const rateBaseBody = reasonBody
  .extend({
    /** Naira per Raff, e.g. 10 or 12.50 */
    nairaPerRaff: z
      .number()
      .min(0.01)
      .max(100_000)
      .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'At most two decimal places (kobo)'),
    /** Each hour moves between these percents from the base; 0 and 0 = a fixed price */
    moveMinPct: z.number().int().min(0).max(30),
    moveMaxPct: z.number().int().min(0).max(30),
  })
  .refine((b) => b.moveMinPct <= b.moveMaxPct, { message: 'The smallest move cannot be above the largest', path: ['moveMinPct'] })

export const salesOptionsBody = reasonBody
  .extend({
    packages: z
      .array(
        z.object({
          naira: z.number().int().min(100).max(10_000_000),
          /** Extra Raffs on top, at most 15% */
          bonusPercent: z.number().int().min(0).max(15),
          label: z.string().trim().max(24).nullable(),
        }),
      )
      .max(8),
    minNaira: z.number().int().min(100).max(10_000_000),
    maxNaira: z.number().int().min(100).max(10_000_000),
  })
  .refine((b) => b.minNaira <= b.maxNaira, { message: 'The minimum cannot be above the maximum', path: ['minNaira'] })
  .refine((b) => b.packages.every((p) => p.naira >= b.minNaira && p.naira <= b.maxNaira), {
    message: 'Every package must be between the minimum and the maximum',
    path: ['packages'],
  })

export const voucherBatchBody = reasonBody.extend({
  vendor: z.string().trim().min(2, 'Who sells them?').max(80),
  note: z.string().trim().max(200).default(''),
  /** Raffs each code adds */
  valueRaffs: z.number().int().min(1).max(100_000),
  count: z.number().int().min(1).max(5000),
  /** Optional; codes stop working at this moment */
  expiresAt: z.string().datetime().nullable(),
})

export const voucherCodeBody = z.object({ code: z.string().trim().min(1).max(40) })

/** A player tag (Players > Tags) */
export const tagBody = z.object({
  name: z.string().trim().min(2).max(30),
  color: z.enum(TAG_COLORS).default('slate'),
  description: z.string().trim().max(200).default(''),
  /** Players see its name on raffles limited to it ("For VIP players") */
  public: z.boolean().default(false),
  /** New players get it when they sign up */
  isDefault: z.boolean().default(false),
  /** Its players cannot enter any raffle */
  blocksEntries: z.boolean().default(false),
  archived: z.boolean().default(false),
})
export type TagBody = z.infer<typeof tagBody>

/** A player's tags, replaced as a whole */
export const userTagsBody = z.object({ tagIds: z.array(z.string().uuid()).max(30), reason: z.string().trim().min(3, 'Say why (3 letters or more)').max(300) })

/** Add a tag to, or take it from, many players at once: player ids, usernames (@ for all-digit ones), phones, emails or Telegram ids */
export const tagMembersBody = z.object({
  action: z.enum(['add', 'remove']),
  players: z.array(z.string().trim().min(2).max(254)).min(1).max(500),
  reason: z.string().trim().min(3, 'Say why (3 letters or more)').max(300),
})

/** How many players a raffle audience reaches */
export const audienceCountBody = z.object({
  include: z.array(z.string().uuid()).max(20).default([]),
  exclude: z.array(z.string().uuid()).max(20).default([]),
  rules: z.array(z.string().uuid()).max(10).default([]),
})

/** An entry rule: a name players see, and conditions (all, or any one of them) */
export const entryRuleBody = z
  .object({
    name: z.string().trim().min(2, 'Name it (2 letters or more)').max(40),
    description: z.string().trim().max(200).default(''),
    match: z.enum(['all', 'any']).default('all'),
    /** Set when the rule is made; an existing rule keeps its own */
    purpose: z.enum(RULE_PURPOSES).default('entry'),
    conditions: z
      .array(z.object({ kind: z.enum(CONDITION_KINDS), value: z.number().int().min(0).max(100_000_000).default(0) }))
      .min(1, 'Add at least one condition')
      .max(10),
    archived: z.boolean().default(false),
  })
  .superRefine((r, ctx) => {
    const seen = new Set<string>()
    r.conditions.forEach((c, i) => {
      if (seen.has(c.kind)) ctx.addIssue({ code: 'custom', path: ['conditions', i, 'kind'], message: 'This condition is already in the rule' })
      seen.add(c.kind)
      if (CONDITIONS[c.kind].numeric && c.kind !== 'raffles_max' && c.value < 1) ctx.addIssue({ code: 'custom', path: ['conditions', i, 'value'], message: 'Enter a number of 1 or more' })
    })
  })

/** Settings > Money guard (super admin) */
export const guardSettingsBody = z.object({
  marginPct: z.number().int().min(0).max(500),
  deliveryNaira: z.number().int().min(0).max(1_000_000),
  fee: z.object({
    percent: z.number().min(0).max(20),
    flatNaira: z.number().int().min(0).max(10_000),
    flatWaivedUnderNaira: z.number().int().min(0).max(1_000_000),
    capNaira: z.number().int().min(0).max(1_000_000),
    extraNaira: z.number().int().min(0).max(10_000),
  }),
  freeFloorPct: z.number().int().min(0).max(90),
  playerSharePct: z.number().int().min(1).max(100),
  minRewardNaira: z.number().int().min(50).max(100_000),
  /** A sell-out raffle is drawn this many minutes after its last entry is sold (1 minute to 24 hours) */
  sellOutDelayMinutes: z.number().int().min(1).max(1440),
})

/** Marks an airtime or data reward as sent by hand */
export const rewardSentBody = z.object({
  network: z.enum(['MTN', 'Airtel', 'Glo', '9mobile']),
  reference: z.string().trim().min(3, 'Enter the top-up reference').max(120),
  note: z.string().trim().max(300).default(''),
})

export const limitsBody = z.object({
  maxEntriesPerUserPerRaffle: z.number().int().min(1).nullable(),
  dailySpendRaffs: z.number().int().min(1).nullable(),
})

export const adjustmentBody = reasonBody.extend({
  /** Signed: positive credits, negative debits */
  raffs: z
    .number()
    .int()
    .refine((n) => n !== 0, 'Enter a non-zero amount')
    .refine((n) => Math.abs(n) <= 1_000_000, 'At most 1,000,000 Raffs in one adjustment'),
})

/** One bulk adjustment: the same amount for every selected player, all or none */
export const BULK_ADJUST_MAX_PLAYERS = 500
/** Guards against a typo multiplied by hundreds of players */
export const BULK_ADJUST_MAX_TOTAL = 10_000_000

export const bulkAdjustmentBody = adjustmentBody
  .extend({
    userIds: z
      .array(z.string().uuid())
      .min(1, 'Select at least one player')
      .max(BULK_ADJUST_MAX_PLAYERS, `At most ${BULK_ADJUST_MAX_PLAYERS} players at a time`)
      .refine((ids) => new Set(ids).size === ids.length, 'A player is selected twice'),
  })
  .refine((b) => Math.abs(b.raffs) * b.userIds.length <= BULK_ADJUST_MAX_TOTAL, {
    message: `At most ${BULK_ADJUST_MAX_TOTAL.toLocaleString('en-NG')} Raffs in all in one bulk adjustment`,
    path: ['raffs'],
  })

export const decisionBody = z.object({
  note: z.string().trim().max(500).default(''),
})

export const EXPENSE_CATEGORIES = ['prize_purchase', 'delivery', 'marketing', 'fees', 'operations', 'other'] as const

export const expenseBody = z.object({
  /** Link to a raffle (its prize delivery, its ads), or leave out for a general cost */
  raffleId: z.string().uuid().nullable().default(null),
  category: z.enum(EXPENSE_CATEGORIES),
  amountNaira: z.number().int().min(1, 'Enter an amount').max(1_000_000_000),
  spentOn: z.string().datetime({ offset: true }),
  note: z.string().trim().min(3, 'Say what it was for').max(300),
})

/* Browser (desktop) sign-in --------------------------------------------------- */

/** POST /admin/v1/auth/web/start: the master password, the admin's username and password */
// Secrets are trimmed: a space picked up by copy and paste or a phone keyboard
// must not make a right password wrong
export const webLoginStartBody = z.object({
  master: z.string().trim().min(1).max(200),
  username: z.string().trim().min(1).max(64),
  password: z.string().trim().min(1).max(200),
})

/**
 * POST /admin/v1/auth/web/verify: the second step (spec 4.1). `code` is the
 * 6 digits from the authenticator app, the email or the old bot, whichever the
 * challenge named. An admin with an authenticator may give `recoveryCode`
 * instead of `code` (one of the ten issued at enrolment, each usable once).
 */
export const webLoginVerifyBody = z
  .object({
    challengeId: z.string().uuid(),
    code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code').optional(),
    /** XXXXX-XXXXX, typed with or without the dash, in any case */
    recoveryCode: z
      .string()
      .trim()
      .min(8)
      .max(24)
      .transform((v) => v.replace(/[\s-]/g, '').toUpperCase())
      .pipe(z.string().regex(/^[A-Z0-9]{10}$/, 'A recovery code is 10 letters and digits'))
      .optional(),
    /** Trust this browser from now on: next time only the admin password is asked (admin/devices.ts) */
    rememberDevice: z.boolean().optional().default(false),
  })
  .refine((b) => (b.code === undefined) !== (b.recoveryCode === undefined), { message: 'Enter the 6-digit code', path: ['code'] })

/* Features -------------------------------------------------------------------- */

/** PUT /admin/v1/features/:key */
export const featureToggleBody = z.object({
  enabled: z.boolean(),
  /** Tell every player (only when turning on) */
  announce: z.boolean().default(false),
  /** The announcement text; defaults to the feature's suggested text */
  message: z.string().trim().min(5).max(3000).optional(),
  reason: z.string().trim().max(500).default(''),
})

/** POST /admin/v1/features/:key/overrides */
export const featureOverrideBody = z.object({
  /** The player id, a username (with or without @), a phone, an email or a Telegram id */
  user: z.string().trim().min(2).max(254),
  enabled: z.boolean(),
  note: z.string().trim().min(3, 'Say why, in a few words').max(300),
  /** Tell that player (only when enabling) */
  notify: z.boolean().default(false),
  message: z.string().trim().min(5).max(3000).optional(),
})

/* Messages -------------------------------------------------------------------- */

export const BROADCAST_AUDIENCES = ['all', 'no_phone', 'inactive', 'users', 'telegram_unclaimed', 'has_balance'] as const

export const broadcastAudience = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }),
  /** Players with no verified phone number yet */
  z.object({ type: z.literal('no_phone') }),
  /** Players who have not opened the app for at least this many days */
  z.object({ type: z.literal('inactive'), days: z.number().int().min(1).max(365) }),
  /** Named players: player ids, usernames (with or without @), phones, emails or Telegram ids */
  z.object({ type: z.literal('users'), users: z.array(z.string().trim().min(2).max(254)).min(1).max(500) }),
  /** People who joined on Telegram and have not set a password yet */
  z.object({ type: z.literal('telegram_unclaimed') }),
  /** Players holding at least one Raff */
  z.object({ type: z.literal('has_balance') }),
])

const BROADCAST_CHANNEL_VALUES = BROADCAST_CHANNELS
const BROADCAST_SMS_MAX = SMS_MAX_CHARS

/**
 * POST /admin/v1/broadcasts and POST /admin/v1/broadcasts/preview: a notice or
 * announcement, on exactly the channels ticked, to every audience member who
 * can be reached on each (spec 3.5 and 8.3.3).
 */
export const broadcastBody = z
  .object({
    /** Bold first line, the inbox heading; optional */
    title: z.string().trim().max(120).default(''),
    /** Plain text; line breaks kept. Sent escaped, so nothing in it is treated as markup. */
    text: z.string().trim().min(2, 'Write the message').max(3500),
    /** Adds an "Open Raffle Win" button (a link, on SMS and email) under the message */
    openButton: z.boolean().default(true),
    audience: broadcastAudience,
    /** At least one. 'telegram' reaches every legacy player who has not blocked the bot, claimed or not. */
    // Left out = ['telegram'], what every announcement was before the web
    // platform, so a client from before it keeps working; the web form always
    // sends the channels ticked.
    channels: z
      .array(z.enum(BROADCAST_CHANNEL_VALUES))
      .min(1, 'Choose at least one channel')
      .max(BROADCAST_CHANNEL_VALUES.length)
      .refine((list) => new Set(list).size === list.length, 'A channel is chosen twice')
      .default(['telegram']),
    /** The text message, written for SMS (plain, at most three pages). Required when 'sms' is chosen. */
    smsText: z.string().trim().max(BROADCAST_SMS_MAX, `At most ${BROADCAST_SMS_MAX} characters (three pages)`).optional(),
    /** Required when 'email' is chosen */
    emailSubject: z.string().trim().max(150).optional(),
    /**
     * Each Telegram message carries that player's own one-time account link.
     * Only with channels exactly ['telegram'] (the link is never stored, and
     * never put in an SMS, an email or the inbox).
     */
    claimLink: z.boolean().default(false),
    /** true: send only to the admin, to see how it looks (their Telegram, or testPhone / testEmail) */
    test: z.boolean().default(false),
    /** Where a test SMS goes; defaults to the phone on the admin's own account */
    testPhone: z.string().trim().max(20).optional(),
    /** Where a test email goes; defaults to the admin's own email */
    testEmail: z.string().trim().max(254).optional(),
  })
  .superRefine((b, ctx) => {
    if (b.channels.includes('sms') && !b.smsText) ctx.addIssue({ code: 'custom', path: ['smsText'], message: 'Write the text message' })
    if (b.channels.includes('email') && !b.emailSubject) ctx.addIssue({ code: 'custom', path: ['emailSubject'], message: 'Write the email subject' })
    if (b.claimLink && !(b.channels.length === 1 && b.channels[0] === 'telegram')) {
      ctx.addIssue({ code: 'custom', path: ['claimLink'], message: 'Account links can only go by Telegram, on its own' })
    }
  })

/** PUT /admin/v1/engagement: reminders, come-back offer, streak rewards, transfer caps */
/** A list of kinds routed to a channel, each at most once */
const routedKinds = z
  .array(z.enum(ROUTABLE_KINDS))
  .max(ROUTABLE_KINDS.length)
  .refine((list) => new Set(list).size === list.length, 'A kind is listed twice')

export const engagementBody = z
  .object({
    reminderMinHours: z.number().int().min(1).max(72),
    reminderMaxHours: z.number().int().min(1).max(72),
    maxRemindersPerSpell: z.number().int().min(0).max(50),
    quietStartHour: z.number().int().min(0).max(23),
    quietEndHour: z.number().int().min(0).max(23),
    comebackAfterHours: z.number().int().min(12).max(24 * 30),
    /** "max 1 Raff": the offer is 0 (off) or 1 */
    comebackRaffs: z.number().int().min(0).max(1),
    comebackCooldownDays: z.number().int().min(1).max(90),
    streakRewards: z.array(z.number().int().min(0).max(1000)).min(1).max(30),
    transferMinRaffs: z.number().int().min(1).max(1_000_000),
    transferDailyMaxRaffs: z.number().int().min(1).max(10_000_000),
    /** messaging.email_kinds: what also goes by email (optional so an older form still saves) */
    emailKinds: routedKinds.optional(),
    /** messaging.sms_kinds: what also goes by text message; never a marketing kind (spec 8.3.2) */
    smsKinds: routedKinds
      .refine((list) => !list.some((k) => (MARKETING_KINDS as readonly string[]).includes(k)), 'Reminders, offers, new raffles and features never go by text message')
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.reminderMaxHours < v.reminderMinHours) {
      ctx.addIssue({ code: 'custom', path: ['reminderMaxHours'], message: 'Must be at least the minimum' })
    }
    if (v.transferDailyMaxRaffs < v.transferMinRaffs) {
      ctx.addIssue({ code: 'custom', path: ['transferDailyMaxRaffs'], message: 'Must be at least the minimum transfer' })
    }
  })

export type RaffleBody = z.infer<typeof raffleBody>
export type GuardSettingsBody = z.infer<typeof guardSettingsBody>
export type RewardSentBody = z.infer<typeof rewardSentBody>
export type FeatureToggleBody = z.infer<typeof featureToggleBody>
export type FeatureOverrideBody = z.infer<typeof featureOverrideBody>
export type BroadcastBody = z.infer<typeof broadcastBody>
export type BroadcastAudience = z.infer<typeof broadcastAudience>
export type EngagementBody = z.infer<typeof engagementBody>
export type ExpenseBody = z.infer<typeof expenseBody>
export type EntryRuleBody = z.infer<typeof entryRuleBody>
export type RateBaseBody = z.infer<typeof rateBaseBody>
export type LimitsBody = z.infer<typeof limitsBody>
export type AdjustmentBody = z.infer<typeof adjustmentBody>
export type BulkAdjustmentBody = z.infer<typeof bulkAdjustmentBody>

/* Data reset (super admin) ------------------------------------------------ */

/**
 * What a reset can clear; "everything" is players, raffles, finance and
 * messages. test_money is finance without what players paid for: every Raffs
 * record except purchases and voucher redemptions goes, and each balance
 * becomes what that player bought (finance, when chosen too, covers it).
 * Admins, settings, feature switches, rate history, the audit log and
 * security events are always kept.
 */
export const RESET_PARTS = ['players', 'raffles', 'finance', 'test_money', 'messages'] as const
export type ResetPart = (typeof RESET_PARTS)[number]

/** The words a super admin types to confirm a reset, per environment */
export function resetPhrase(env: 'production' | 'staging' | 'development' | 'test'): string {
  return env === 'production' ? 'RESET LIVE' : env === 'staging' ? 'RESET TEST' : 'RESET DEV'
}

export const resetBody = reasonBody.extend({
  parts: z.array(z.enum(RESET_PARTS)).min(1, 'Choose what to reset').max(RESET_PARTS.length),
  /** Must equal resetPhrase(env) exactly */
  confirm: z.string().trim().max(40),
})

export const deletePlayerBody = reasonBody.extend({
  /** The player's username, typed again */
  confirm: z.string().trim().max(64),
})

/** Analytics: the period in days */
export const analyticsQuery = z.object({
  days: z.coerce
    .number()
    .int()
    .refine((n): n is 7 | 30 | 90 => n === 7 || n === 30 || n === 90, 'Choose 7, 30 or 90 days')
    .default(30),
})

/* Password reset through Telegram (the email form is in admin-web.ts) ------ */

const resetLink = { token: z.string().min(30).max(100), initData: z.string().min(1).max(8192) }
export const resetCheckBody = z.object(resetLink)
// Trimmed like every sign-in trims, so the password set here is the one that works there
const newSecret = z.string().trim().min(12, 'Use at least 12 characters').max(200)
export const resetCompleteBody = z
  .object({ ...resetLink, password: newSecret.optional(), master: newSecret.optional() })
  .refine((b) => b.password !== undefined || b.master !== undefined, { message: 'Set a new password, a new master password, or both', path: ['password'] })
