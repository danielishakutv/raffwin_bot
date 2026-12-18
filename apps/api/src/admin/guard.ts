/**
 * Admin side of the money guard: its settings (super admins), and the
 * consolation airtime and data that an admin sends by hand and then marks
 * as sent here, which tells the winner through the bot.
 */
import { eq, sql } from 'drizzle-orm'
import type { GuardSettingsBody, RewardSentBody } from '@raffwin/shared/admin-schemas'
import type { AdminGuard, AdminReward } from '@raffwin/shared/admin-types'
import type { AppContext } from '../context'
import { consolationRewards, raffles, users } from '../db/schema'
import { escapeHtml } from '../lib/html'
import { HttpError } from '../lib/http-error'
import { guardParams } from '../services/guard'
import { enqueue } from '../services/notify'
import { getSetting, putSetting } from '../services/settings'
import { appendAudit } from './audit'
import { rewardsFor } from './operations'

async function settingsOf(ctx: AppContext): Promise<GuardSettingsBody> {
  return {
    marginPct: await getSetting(ctx.db, 'guard.margin_pct'),
    deliveryNaira: await getSetting(ctx.db, 'guard.delivery_naira'),
    fee: await getSetting(ctx.db, 'guard.fee'),
    freeFloorPct: await getSetting(ctx.db, 'guard.free_floor_pct'),
    playerSharePct: await getSetting(ctx.db, 'guard.player_share_pct'),
    minRewardNaira: await getSetting(ctx.db, 'guard.min_reward_naira'),
    sellOutDelayMinutes: await getSetting(ctx.db, 'guard.sell_out_delay_min'),
  }
}

export async function getGuard(ctx: AppContext): Promise<AdminGuard> {
  return { settings: await settingsOf(ctx), params: await guardParams(ctx.db, ctx.now()) }
}

/** Applies to raffles opened from now on; a live raffle keeps the plan it opened with. */
export async function putGuard(ctx: AppContext, adminId: string, body: GuardSettingsBody): Promise<AdminGuard> {
  const before = await settingsOf(ctx)
  await ctx.db.transaction(async (tx) => {
    await putSetting(tx, 'guard.margin_pct', body.marginPct, adminId)
    await putSetting(tx, 'guard.delivery_naira', body.deliveryNaira, adminId)
    await putSetting(tx, 'guard.fee', body.fee, adminId)
    await putSetting(tx, 'guard.free_floor_pct', body.freeFloorPct, adminId)
    await putSetting(tx, 'guard.player_share_pct', body.playerSharePct, adminId)
    await putSetting(tx, 'guard.min_reward_naira', body.minRewardNaira, adminId)
    await putSetting(tx, 'guard.sell_out_delay_min', body.sellOutDelayMinutes, adminId)
    await appendAudit(tx, { adminId, action: 'settings.guard', targetType: 'settings', before, after: body })
  })
  return getGuard(ctx)
}

export async function pendingRewards(ctx: AppContext): Promise<AdminReward[]> {
  return rewardsFor(ctx, 'pending')
}

const naira = (n: number) => `₦${n.toLocaleString('en-NG')}`

/** An airtime or data reward was sent by hand: record how, and tell the winner. */
export async function markRewardSent(ctx: AppContext, adminId: string, id: string, body: RewardSentBody): Promise<AdminReward> {
  const raffleId = await ctx.db.transaction(async (tx) => {
    const [row] = await tx.select().from(consolationRewards).where(eq(consolationRewards.id, id)).for('update')
    if (!row) throw new HttpError('NOT_FOUND', 'No such reward.')
    if (row.status !== 'pending') throw new HttpError('INVALID_INPUT', row.status === 'sent' ? 'This reward is already marked as sent.' : 'This reward was paid in Raffs by the draw.')
    await tx
      .update(consolationRewards)
      .set({ status: 'sent', network: body.network, sentReference: body.reference, sentNote: body.note || null, sentByAdminId: adminId, sentAt: sql`now()` })
      .where(eq(consolationRewards.id, id))
    await appendAudit(tx, {
      adminId,
      action: 'reward.sent',
      targetType: 'consolation_reward',
      targetId: id,
      before: { status: row.status },
      after: { network: body.network, reference: body.reference, amountNaira: row.amountNaira, kind: row.kind },
    })
    const [winner] = row.userId
      ? await tx.select({ id: users.id, telegramId: users.telegramId }).from(users).where(eq(users.id, row.userId))
      : []
    const [raffle] = await tx.select({ prizeName: raffles.prizeName }).from(raffles).where(eq(raffles.id, row.raffleId))
    if (winner && winner.telegramId !== null) {
      const what = row.kind === 'data' ? `${naira(row.amountNaira)} data` : `${naira(row.amountNaira)} airtime`
      await enqueue(tx, {
        userId: winner.id,
        telegramId: winner.telegramId,
        kind: 'raffle_won',
        text: `<b>Your ${escapeHtml(what)} is on its way</b>\n\nWe have sent your reward from the ${escapeHtml(raffle?.prizeName ?? '')} raffle to ${escapeHtml(row.phone ?? 'your number')} (${escapeHtml(body.network)}). Reference: ${escapeHtml(body.reference)}.`,
        dedupeKey: `reward_sent:${id}`,
      })
    }
    return row.raffleId
  })
  const list = await rewardsFor(ctx, [raffleId])
  return list.find((r) => r.id === id) as AdminReward
}
