/**
 * The player's own account: bootstrap, profile, phone, KYC, contact
 * preferences, reminders, onboarding. Accounts are made complete at sign-up
 * (services/web-auth/signup.ts) or, for Telegram-era players, on their first
 * open of the bot (services/auth.ts). Phone and email change only through
 * /v1/account/contact (spec 1.6); the other personal details beyond the name
 * are asked for only on the KYC page, to deliver a prize to the player's
 * nearest motor park.
 */
import { and, eq, isNull, ne, or, sql } from 'drizzle-orm'
import type { Bootstrap, ContactPrefs, PlayerStats, Profile } from '@raffwin/shared'
import type { KycBody, ProfilePatchBody } from '@raffwin/shared/schemas'
import type { AppContext, RequestMeta } from '../context'
import { uniqueViolation } from '../db/client'
import { adminUsers, deliveryPoints, users, type DeliveryPointRow, type UserRow } from '../db/schema'
import { HttpError } from '../lib/http-error'
import { claimComeback, setReminders } from './engagement'
import { featuresFor } from './features'
import { recentTransactions } from './ledger'
import { voidCodesToOldContact } from './web-auth/accounts'
import { flagSelfReferral, phoneInUseError, requirePhone, saveVerifiedPhone, telegramPhoneRefused, verifyContactProof } from './phone'
import { entriesForPlayer, listForPlayer } from './raffles'
import { tagStateOf, type TagState } from './tags'
import { playerStats } from './entry-rules'

const NO_STATS: PlayerStats = { raffles: 0, drawnRaffles: 0, balance: 0, bought: 0, accountDays: 0, referrals: 0, phoneVerified: false, kycComplete: false, wins: 0 }

export function toProfile(user: UserRow, delivery: DeliveryPointRow | null, isAdmin: boolean, tags: TagState = { tagIds: [], blocked: false }, stats: PlayerStats = NO_STATS): Profile | null {
  if (!user.signedUpAt || !user.username || !user.fullName) return null
  return {
    id: user.id,
    fullName: user.fullName,
    username: user.username,
    phone: user.phone,
    phoneVerified: user.phoneVerifiedAt !== null,
    email: user.email,
    emailVerified: user.email !== null && user.emailVerifiedAt !== null,
    hasPassword: user.passwordHash !== null,
    signupChannel: user.signupChannel,
    createdAt: user.signedUpAt.toISOString(),
    telegramId: user.telegramId,
    referralCode: user.referralCode,
    delivery: delivery ? { state: delivery.state, city: delivery.city, motorPark: delivery.motorPark } : null,
    kycComplete: user.kycCompletedAt !== null,
    isAdmin,
    contactPrefs: { whatsapp: user.contactWhatsapp, telegram: user.contactTelegram, email: user.contactEmail },
    // Identity documents are not collected (16 Oct): delivery is to a motor park, by name and phone
    verification: { status: 'unverified', idImage: null, selfieImage: null, submittedAt: null },
    remindersOn: user.remindersOptOutAt === null,
    tagIds: tags.tagIds,
    rafflesBlocked: tags.blocked,
    stats,
  }
}

async function loadDelivery(ctx: AppContext, userId: string): Promise<DeliveryPointRow | null> {
  const [row] = await ctx.db.select().from(deliveryPoints).where(eq(deliveryPoints.userId, userId))
  return row ?? null
}

/**
 * True for an active admin's Telegram account: the one it is bound to, or,
 * before its first sign-in, the account whose username the super admin named.
 * This only decides whether the app shows the Admin card; getting in still
 * needs the full bot sign-in.
 */
export async function isAdminAccount(ctx: AppContext, user: Pick<UserRow, 'telegramId' | 'tgUsername'>): Promise<boolean> {
  // Admin accounts are bound to Telegram; an account made on the web is never one here
  if (user.telegramId === null) return false
  const tgUsername = user.tgUsername?.toLowerCase() ?? null
  const [row] = await ctx.db
    .select({ id: adminUsers.id })
    .from(adminUsers)
    .where(
      and(
        eq(adminUsers.status, 'active'),
        or(
          eq(adminUsers.telegramId, user.telegramId),
          tgUsername ? and(isNull(adminUsers.telegramId), eq(adminUsers.telegramUsername, tgUsername)) : undefined,
        ),
      ),
    )
  return !!row
}

async function reload(ctx: AppContext, userId: string): Promise<UserRow> {
  const [row] = await ctx.db.select().from(users).where(eq(users.id, userId))
  if (!row) throw new Error(`user ${userId} vanished`)
  return row
}

function requireAccount(user: UserRow): void {
  if (!user.signedUpAt) throw new HttpError('NOT_SIGNED_IN', 'Sign in again.')
}

async function profileOf(ctx: AppContext, user: UserRow): Promise<Profile> {
  const [delivery, admin, tags, stats] = await Promise.all([loadDelivery(ctx, user.id), isAdminAccount(ctx, user), tagStateOf(ctx.db, user.id), playerStats(ctx.db, user.id)])
  const profile = toProfile(user, delivery, admin, tags, stats)
  if (!profile) throw new HttpError('NOT_SIGNED_IN', 'Sign in again.')
  return profile
}

/**
 * A pending come-back offer is credited on this open, before the balance is
 * read, so the balance the app shows already includes it. A failed claim is
 * logged and the app opens without it: the offer stays unclaimed for the next
 * open, and a bonus must never stop a player getting in.
 */
async function claimWelcomeBack(ctx: AppContext, userId: string): Promise<{ raffs: number } | null> {
  try {
    return await claimComeback(ctx, userId)
  } catch (error) {
    ctx.log.error({ err: error, userId }, 'come-back offer claim failed; opening the app without it')
    return null
  }
}

export async function bootstrap(ctx: AppContext, user: UserRow): Promise<Bootstrap> {
  const welcomeBack = await claimWelcomeBack(ctx, user.id)
  // Always read again, not only after our own claim: a second open at the same moment
  // gets null (the first open's claim won) and must still show the balance with it
  const current = await reload(ctx, user.id)
  const [profile, raffleList, entryList, transactions, features] = await Promise.all([
    profileOf(ctx, current),
    listForPlayer(ctx.db, current.id, ctx.now(), ctx.cache),
    entriesForPlayer(ctx.db, current.id),
    recentTransactions(ctx.db, current.id),
    featuresFor(ctx.db, current.id),
  ])
  return {
    profile,
    onboardingComplete: current.onboardingCompletedAt !== null,
    balance: current.balanceCache,
    raffles: raffleList,
    entries: entryList,
    transactions,
    features,
    welcomeBack,
  }
}

export async function isUsernameAvailable(ctx: AppContext, username: string, selfId: string): Promise<boolean> {
  const [taken] = await ctx.db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.username, username), ne(users.id, selfId)))
  return !taken
}

/** Maps a unique-index race to the error the form already knows how to show. */
function conflictError(error: unknown): HttpError | null {
  const constraint = uniqueViolation(error)
  if (constraint === 'users_username_key') return new HttpError('USERNAME_TAKEN', 'That username is already taken.')
  if (constraint === 'users_phone_key') return phoneInUseError()
  return null
}

/**
 * The phone alone (onboarding step, the dashboard card, or before an entry):
 * from Telegram's signed contact share, only when the contact is this account
 * itself. Does not complete KYC.
 */
export async function savePhone(ctx: AppContext, user: UserRow, contactProof: string, meta: RequestMeta): Promise<Profile> {
  requireAccount(user)
  const phone = await verifyContactProof(ctx, user, contactProof, meta)
  return profileOf(ctx, await saveVerifiedPhone(ctx, user, phone, 'app', meta))
}

/**
 * KYC: name, the verified phone on the account, and the motor park to
 * deliver to (spec 1.6). The phone is verified beforehand (a code, or for a
 * Telegram-era client a signed contact share sent along as contactProof,
 * still accepted); without one the answer is PHONE_REQUIRED and the app
 * opens the add-phone flow (spec 8.1.14).
 */
export async function saveKyc(ctx: AppContext, user: UserRow, body: KycBody, meta: RequestMeta): Promise<Profile> {
  requireAccount(user)
  // Only a contact share writes the phone. Without one the phone on the row is left as it is: writing
  // back the copy read at the start of this request would undo a contact change made meanwhile (an
  // old number back on the account, or the new one wiped)
  const phone = body.contactProof ? await verifyContactProof(ctx, user, body.contactProof, meta) : null
  if (!body.contactProof) await requirePhone(ctx, user)

  const now = new Date(ctx.now())
  try {
    await ctx.db.transaction(async (tx) => {
      const saved = await tx
        .update(users)
        .set({
          fullName: body.fullName,
          ...(phone ? { phone, phoneVerifiedAt: now } : {}),
          kycCompletedAt: sql`coalesce(${users.kycCompletedAt}, ${now})`,
          updatedAt: sql`now()`,
        })
        // A contact share is refused once there is a password (phone.ts); a password set meanwhile still wins
        .where(body.contactProof ? and(eq(users.id, user.id), isNull(users.passwordHash)) : eq(users.id, user.id))
        .returning({ id: users.id })
      if (saved.length === 0) await telegramPhoneRefused(ctx, user.id, meta)
      // A reset or claim code sent to a number this replaces dies with it (AUTH-2)
      if (body.contactProof && user.phone !== null && user.phone !== phone) await voidCodesToOldContact(tx, user.id, user.phone, now.getTime())
      const point = { state: body.state, city: body.city, motorPark: body.motorPark }
      await tx
        .insert(deliveryPoints)
        .values({ userId: user.id, ...point })
        .onConflictDoUpdate({ target: deliveryPoints.userId, set: { ...point, updatedAt: sql`now()` } })
    })
  } catch (error) {
    if (uniqueViolation(error) === 'users_phone_key' && phone) await flagSelfReferral(ctx, user, phone, meta)
    throw conflictError(error) ?? error
  }
  return profileOf(ctx, await reload(ctx, user.id))
}

export async function completeOnboarding(ctx: AppContext, user: UserRow): Promise<{ onboardingComplete: boolean }> {
  requireAccount(user)
  await ctx.db
    .update(users)
    .set({ onboardingCompletedAt: sql`coalesce(${users.onboardingCompletedAt}, now())`, updatedAt: sql`now()` })
    .where(eq(users.id, user.id))
  return { onboardingComplete: true }
}

export async function getProfile(ctx: AppContext, user: UserRow): Promise<Profile> {
  requireAccount(user)
  return profileOf(ctx, user)
}

export async function updateProfile(ctx: AppContext, user: UserRow, patch: ProfilePatchBody): Promise<Profile> {
  requireAccount(user)
  if (patch.username && !(await isUsernameAvailable(ctx, patch.username, user.id))) {
    throw new HttpError('USERNAME_TAKEN', 'That username is already taken.')
  }
  try {
    await ctx.db
      .update(users)
      .set({ ...patch, updatedAt: sql`now()` })
      .where(eq(users.id, user.id))
  } catch (error) {
    throw conflictError(error) ?? error
  }
  return profileOf(ctx, await reload(ctx, user.id))
}

export async function updateContactPrefs(ctx: AppContext, user: UserRow, prefs: ContactPrefs): Promise<Profile> {
  requireAccount(user)
  await ctx.db
    .update(users)
    .set({
      contactWhatsapp: prefs.whatsapp,
      contactTelegram: prefs.telegram,
      contactEmail: prefs.email,
      updatedAt: sql`now()`,
    })
    .where(eq(users.id, user.id))
  return profileOf(ctx, await reload(ctx, user.id))
}

/** Bot reminders and come-back offers on or off (announcements are not affected). */
export async function updateReminders(ctx: AppContext, user: UserRow, on: boolean): Promise<Profile> {
  requireAccount(user)
  await setReminders(ctx, user.id, on)
  return profileOf(ctx, await reload(ctx, user.id))
}
