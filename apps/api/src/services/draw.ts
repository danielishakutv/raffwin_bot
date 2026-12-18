/**
 * The draw (decision of 19 Oct). Runs on its own worker loop every few
 * seconds (services/worker.ts), so a raffle is settled within seconds of its
 * deadline and every open app sees the result on its next live poll.
 *
 *   at opening   a secret seed is fixed and its SHA-256 published
 *                (seed_commitment); raffles opened before this existed get
 *                theirs on the first pass after deploy, still before their deadline
 *   at deadline  fewer than minEntriesToDraw() tickets sold (5, or the number of
 *                prizes if larger): nothing to draw, so the raffle is cancelled and
 *                every entry refunded in full (approvals.cancelRaffle);
 *                a guarded raffle (plan locked at opening) short of its threshold:
 *                refunded the same way, or a consolation draw (drawConsolation)
 *                of at most 3 winners sharing the pool, as the plan says;
 *                otherwise one winning ticket per place, distinct tickets, picked
 *                from the seed (pickWinningTickets), Raffs prizes credited, the
 *                seed published, the winners and every entrant told by the bot
 *
 * Everything for one raffle happens in one transaction under the raffle's row
 * lock (the same lock entries and admin edits take), so an entry or an edit
 * can never land between "the deadline passed" and "the winners were picked".
 */
import { createHash, randomBytes } from 'node:crypto'
import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm'
import {
  audienceOf,
  consolationAmounts,
  consolationPool,
  drawsAnyway,
  eligibleShapes,
  minEntriesToDraw,
  prizeLabel,
  promoLoss,
  REWARD_STEP_NAIRA,
  type ConsolationShape,
  type RafflePlan,
  type RewardKind,
} from '@raffwin/shared'
import type { AppContext } from '../context'
import { consolationRewards, entries, marketingCosts, rafflePrizes, raffles, users, type RaffleRow } from '../db/schema'
import { appendAudit } from '../admin/audit'
import { cancelRaffle } from '../admin/approvals'
import { escapeHtml } from '../lib/html'
import { sha256Hex } from '../lib/crypto'
import { stopDrawReminders } from './draw-reminders'
import { rulesOkSql } from './entry-rules'
import { post, type Tx } from './ledger'
import { createBroadcast, enqueue, openAppButton } from './notify'
import { forgetRaffles } from '../lib/shared-cache'

/** A fresh secret seed and the commitment published while entries are open. */
export function newDrawSeed(): { seed: string; commitment: string } {
  const seed = randomBytes(32).toString('hex')
  return { seed, commitment: sha256Hex(seed) }
}

/**
 * Winning ticket numbers, index 0 = 1st place. Deterministic: anyone holding
 * the published seed, the raffle id and the number of tickets sold gets the
 * same tickets (the method is spelled out in @raffwin/shared DRAW_METHOD).
 */
export function pickWinningTickets(seed: string, raffleId: string, sold: number, places: number): number[] {
  if (places > sold) throw new Error(`cannot draw ${places} distinct tickets from ${sold}`)
  return pickWinners(seed, raffleId, sold, places).tickets
}

/**
 * pickWinningTickets with winner conditions (owner, 11 Dec): a ticket that may not win
 * (`canWin` false) is passed over exactly like one that has already won, so the order stays
 * the seed's. `eligible` = how many tickets may win; places past it go unawarded (fewer
 * tickets back). `passed` lists the passed-over tickets once each, in the order they came up,
 * so anyone re-running the draw from the seed can follow it.
 */
export function pickWinners(
  seed: string,
  raffleId: string,
  sold: number,
  places: number,
  canWin: (ticket: number) => boolean = () => true,
  eligible = sold,
): { tickets: number[]; passed: number[] } {
  const taken = new Set<number>()
  const passed = new Set<number>()
  const tickets: number[] = []
  for (let place = 1; place <= Math.min(places, eligible); place++) {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 5_000_000) throw new Error(`raffle ${raffleId}: no ticket found for place ${place}`)
      const digest = createHash('sha256').update(`${seed}:${raffleId}:${sold}:${place}:${attempt}`).digest('hex')
      const ticket = Number(BigInt(`0x${digest}`) % BigInt(sold)) + 1
      if (taken.has(ticket) || passed.has(ticket)) continue
      if (!canWin(ticket)) {
        passed.add(ticket)
        continue
      }
      taken.add(ticket)
      tickets.push(ticket)
      break
    }
  }
  return { tickets, passed: [...passed] }
}

/** A raffle's entries as ticket ranges, in ticket order */
type TicketRange = { id: string; userId: string; ticketFrom: number; ticketTo: number }

async function ticketRanges(tx: Tx, raffleId: string): Promise<TicketRange[]> {
  return tx
    .select({ id: entries.id, userId: entries.userId, ticketFrom: entries.ticketFrom, ticketTo: entries.ticketTo })
    .from(entries)
    .where(eq(entries.raffleId, raffleId))
    .orderBy(asc(entries.ticketFrom))
}

/** The entry holding `ticket` (binary search over ranges in ticket order) */
function rangeOf(ranges: TicketRange[], ticket: number, raffleId: string): TicketRange {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const e = ranges[mid] as TicketRange
    if (ticket < e.ticketFrom) hi = mid - 1
    else if (ticket > e.ticketTo) lo = mid + 1
    else return e
  }
  throw new Error(`raffle ${raffleId}: no entry holds ticket ${ticket}`)
}

/**
 * Winner rules (owner, 11 Dec): the entrants who meet every one at the draw, measured like
 * entry rules with this raffle left out of the counts. null = the raffle has no winner rules.
 */
async function winnersAllowed(tx: Tx, raffle: RaffleRow): Promise<Set<string> | null> {
  const ids = audienceOf(raffle.audience).winRules
  if (!ids.length) return null
  const ok = rulesOkSql(sql`x.id`, sql`${JSON.stringify({ rules: ids })}::jsonb`, sql`${raffle.id}`)
  const res = await tx.execute(sql`select x.id::text as id from (select distinct user_id as id from entries where raffle_id = ${raffle.id}) x where ${ok}`)
  return new Set((res.rows as { id: string }[]).map((r) => r.id))
}

/** Tickets whose owners may win */
function eligibleTickets(ranges: TicketRange[], allowed: Set<string> | null): number {
  return ranges.reduce((n, e) => n + (!allowed || allowed.has(e.userId) ? e.ticketTo - e.ticketFrom + 1 : 0), 0)
}

/** "@ada_obi", or a first name for a player without a username. Never a phone or a full name. */
export function publicName(u: { username: string | null; fullName: string | null; tgFirstName: string | null }): string {
  if (u.username) return `@${u.username}`
  const first = (u.fullName ?? u.tgFirstName ?? '').trim().split(/\s+/)[0]
  return first || 'A player'
}

/** Gives every open raffle without a commitment its seed now, long before it can draw. */
export async function ensureSeedCommitments(ctx: AppContext): Promise<number> {
  const missing = await ctx.db
    .select({ id: raffles.id })
    .from(raffles)
    .where(and(eq(raffles.status, 'open'), isNull(raffles.seedCommitment)))
  for (const { id } of missing) {
    const { seed, commitment } = newDrawSeed()
    await ctx.db.transaction(async (tx) => {
      const [row] = await tx
        .update(raffles)
        .set({ drawSeed: seed, seedCommitment: commitment })
        .where(and(eq(raffles.id, id), isNull(raffles.seedCommitment)))
        .returning({ id: raffles.id })
      if (row) await appendAudit(tx, { adminId: null, action: 'raffle.seed_committed', targetType: 'raffle', targetId: id, after: { commitment, late: true } })
    })
  }
  return missing.length
}

export interface DrawPass {
  drawn: number
  cancelled: number
  failed: number
}

/** One pass: settles every open raffle whose deadline has passed. A failure is logged and retried next pass. */
export async function runDrawsOnce(ctx: AppContext): Promise<DrawPass> {
  const due = await ctx.db
    .select({ id: raffles.id })
    .from(raffles)
    .where(and(eq(raffles.status, 'open'), lte(raffles.deadline, new Date(ctx.now()))))
    .orderBy(asc(raffles.deadline))
  const pass: DrawPass = { drawn: 0, cancelled: 0, failed: 0 }
  for (const { id } of due) {
    try {
      const outcome = await settleRaffle(ctx, id)
      if (outcome !== 'skipped') forgetRaffles(ctx.cache)
      if (outcome === 'drawn') pass.drawn += 1
      if (outcome === 'cancelled') pass.cancelled += 1
    } catch (error) {
      pass.failed += 1
      ctx.log.error({ err: error, raffleId: id }, 'draw failed; it is tried again on the next pass')
    }
  }
  return pass
}

/** Draws or cancels one raffle whose deadline has passed. 'skipped' = someone else settled it first. */
export async function settleRaffle(ctx: AppContext, raffleId: string): Promise<'drawn' | 'cancelled' | 'skipped'> {
  const at = new Date(ctx.now())
  return ctx.db.transaction(async (tx) => {
    const [raffle] = await tx.select().from(raffles).where(eq(raffles.id, raffleId)).for('update')
    if (!raffle || raffle.status !== 'open' || raffle.deadline.getTime() > at.getTime()) return 'skipped'
    const prizes = await tx.select().from(rafflePrizes).where(eq(rafflePrizes.raffleId, raffleId)).orderBy(asc(rafflePrizes.position))
    const need = minEntriesToDraw(prizes.length)

    if (raffle.entriesCount < need) {
      const result = await cancelRaffle(tx, raffleId, null, at, { sold: raffle.entriesCount, need })
      await appendAudit(tx, {
        adminId: null,
        action: 'raffle.not_drawn',
        targetType: 'raffle',
        targetId: raffleId,
        after: { reason: 'too_few_entries', sold: raffle.entriesCount, need, ...result },
      })
      return 'cancelled'
    }

    // Winner rules: nobody who entered meets them, so nobody can win; everyone is refunded
    const allowed = await winnersAllowed(tx, raffle)
    if (allowed && allowed.size === 0) {
      const result = await cancelRaffle(tx, raffleId, null, at, { noWinner: true })
      await appendAudit(tx, {
        adminId: null,
        action: 'raffle.not_drawn',
        targetType: 'raffle',
        targetId: raffleId,
        after: { reason: 'no_eligible_winner', sold: raffle.entriesCount, ...result },
      })
      return 'cancelled'
    }

    const plan = raffle.plan
    // A promotion draws its prizes whatever sells; the loss is recorded as marketing cost (drawWinners)
    if (plan && raffle.entriesCount < plan.threshold && !drawsAnyway(plan)) {
      const consolation = plan.fallback === 'refund' ? null : await drawConsolation(ctx, tx, raffle, plan, plan.fallback, at, allowed)
      if (consolation) return 'drawn'
      const notReached = { sold: raffle.entriesCount, need: plan.threshold }
      const result = await cancelRaffle(tx, raffleId, null, at, notReached)
      await appendAudit(tx, {
        adminId: null,
        action: 'raffle.not_drawn',
        targetType: 'raffle',
        targetId: raffleId,
        after: { reason: plan.fallback === 'refund' ? 'below_threshold' : 'below_threshold_no_consolation', ...notReached, ...result },
      })
      return 'cancelled'
    }

    await drawWinners(ctx, tx, raffle, prizes, at, allowed)
    return 'drawn'
  })
}

/** A whole number from SHA-256 of `input`, mod `n` */
function hashMod(input: string, n: number): number {
  return Number(BigInt(`0x${createHash('sha256').update(input).digest('hex')}`) % BigInt(n))
}

const nairaText = (n: number) => `₦${n.toLocaleString('en-NG')}`

function rewardLabel(kind: RewardKind, amountNaira: number, raffs: number): string {
  if (kind === 'raffs') return `${raffs.toLocaleString('en-NG')} Raffs`
  return `${nairaText(amountNaira)} ${kind === 'data' ? 'data' : 'airtime'}`
}

/**
 * The threshold was not reached (owner, 10 Dec): the prizes are not drawn.
 * The pool is what the sold entries brought in less the margin; at most 3
 * different players win from it, in one of three shapes picked from the seed
 * among those the pool allows (CONSOLATION_METHOD): one big winner, two who
 * share it, or three who get about 60% of what they spent. Raffs are credited
 * now; airtime and data wait for an admin to send them. Null when the pool
 * allows no shape (then the caller refunds everyone).
 */
async function drawConsolation(ctx: AppContext, tx: Tx, raffle: RaffleRow, plan: RafflePlan, kind: RewardKind, at: Date, allowed: Set<string> | null): Promise<'drawn' | null> {
  const sold = raffle.entriesCount
  const list = await tx
    .select({ userId: entries.userId, ticketFrom: entries.ticketFrom, ticketTo: entries.ticketTo, raffsSpent: entries.raffsSpent })
    .from(entries)
    .where(eq(entries.raffleId, raffle.id))
    .orderBy(asc(entries.ticketFrom))
  const spent = new Map<string, number>()
  for (const e of list) spent.set(e.userId, (spent.get(e.userId) ?? 0) + e.raffsSpent)

  const pool = consolationPool(plan, sold)
  const minReward = kind === 'raffs' ? Math.max(1, Math.ceil(plan.baseNairaPerRaff)) : plan.minRewardNaira
  // Winner rules: only players who meet them can be picked
  const canWin = (userId: string) => !allowed || allowed.has(userId)
  const players = [...spent.keys()].filter(canWin).length
  const shapes = eligibleShapes(pool, players, minReward)
  if (shapes.length === 0) return null

  const late = !raffle.drawSeed
  const seed = raffle.drawSeed ?? newDrawSeed().seed
  const commitment = raffle.seedCommitment ?? sha256Hex(seed)
  const shape = shapes[hashMod(`${seed}:${raffle.id}:${sold}:shape`, shapes.length)] as ConsolationShape

  // Winning tickets, each from a player who has not won yet
  const ownerOf = (ticket: number): string => {
    let lo = 0
    let hi = list.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const e = list[mid] as (typeof list)[number]
      if (ticket < e.ticketFrom) hi = mid - 1
      else if (ticket > e.ticketTo) lo = mid + 1
      else return e.userId
    }
    throw new Error(`raffle ${raffle.id}: no entry holds ticket ${ticket} of ${sold}`)
  }
  const picks: { ticket: number; userId: string }[] = []
  const passed = new Set<number>()
  for (let place = 1; place <= shape; place++) {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 5_000_000) throw new Error(`raffle ${raffle.id}: no new winner found for consolation place ${place}`)
      const ticket = hashMod(`${seed}:${raffle.id}:${sold}:c${place}:${attempt}`, sold) + 1
      const userId = ownerOf(ticket)
      if (!canWin(userId)) {
        passed.add(ticket)
        continue
      }
      if (!picks.some((p) => p.userId === userId)) {
        picks.push({ ticket, userId })
        break
      }
    }
  }
  const amounts = consolationAmounts(
    shape,
    pool,
    picks.map((p) => (spent.get(p.userId) ?? 0) * plan.baseNairaPerRaff),
    minReward,
    kind === 'raffs' ? 1 : REWARD_STEP_NAIRA,
  )

  // Raffle locked first, then the winners in id order (the global lock order)
  const ids = [...new Set(picks.map((p) => p.userId))].sort()
  const people = await tx
    .select({ id: users.id, telegramId: users.telegramId, username: users.username, fullName: users.fullName, tgFirstName: users.tgFirstName, phone: users.phone })
    .from(users)
    .where(sql`${users.id} = any(${sql.param(ids)}::uuid[])`)
    .orderBy(asc(users.id))
    .for('update')
  const byId = new Map(people.map((p) => [p.id, p]))

  const results: { position: number; ticket: number; userId: string; name: string; label: string; amountNaira: number; raffs: number }[] = []
  for (const [i, pick] of picks.entries()) {
    const person = byId.get(pick.userId)
    if (!person) throw new Error(`winner ${pick.userId} not found`)
    const raffs = kind === 'raffs' ? Math.max(1, Math.floor((amounts[i] as number) / plan.baseNairaPerRaff)) : 0
    const amountNaira = kind === 'raffs' ? Math.max(1, Math.round(raffs * plan.baseNairaPerRaff)) : (amounts[i] as number)
    const [reward] = await tx
      .insert(consolationRewards)
      .values({
        raffleId: raffle.id,
        position: i + 1,
        userId: person.id,
        ticket: pick.ticket,
        kind,
        amountNaira,
        raffs,
        phone: person.phone,
        status: kind === 'raffs' ? 'credited' : 'pending',
      })
      .returning({ id: consolationRewards.id })
    if (!reward) throw new Error('consolation reward insert returned no row')
    const label = rewardLabel(kind, amountNaira, raffs)
    if (raffs) {
      await post(tx, {
        userId: person.id,
        type: 'prize',
        raffs,
        note: `Consolation prize: ${label} (${raffle.prizeName}, ticket ${pick.ticket})`,
        referenceType: 'consolation_reward',
        referenceId: reward.id,
      })
    }
    results.push({ position: i + 1, ticket: pick.ticket, userId: person.id, name: publicName(person), label, amountNaira, raffs })
  }

  const rewardsNaira = results.reduce((sum, r) => sum + r.amountNaira, 0)
  await stopDrawReminders(tx, raffle.id, at)
  await tx
    .update(raffles)
    .set({
      status: 'drawn',
      drawnAt: at,
      drawSeed: seed,
      seedCommitment: commitment,
      outcome: { type: 'consolation', sold, threshold: plan.threshold, shape, poolNaira: pool, kind, rewardsNaira, ...(passed.size ? { passed: [...passed] } : {}) },
      updatedAt: sql`now()`,
    })
    .where(eq(raffles.id, raffle.id))
  await appendAudit(tx, {
    adminId: null,
    action: 'raffle.consolation_drawn',
    targetType: 'raffle',
    targetId: raffle.id,
    after: { sold, threshold: plan.threshold, seed, commitment, committedLate: late, shape, poolNaira: pool, rewardsNaira, kind, passed: [...passed], winners: results.map(({ position, ticket, userId, amountNaira, raffs }) => ({ position, ticket, userId, amountNaira, raffs })) },
  })

  const board = results.map((r) => `${prizeLabel(r.position, results.length)}: ${r.name} (ticket ${r.ticket}) wins ${r.label}`)
  await createBroadcast(tx, {
    kind: 'raffle_drawn',
    title: `Consolation winners: ${raffle.prizeName}`,
    text: [
      `The ${raffle.prizeName} needed ${plan.threshold.toLocaleString('en-NG')} entries and ${sold.toLocaleString('en-NG')} were sold, so it was not drawn. Instead, a consolation draw:`,
      '',
      ...board,
      '',
      'Open Raffle Win to watch it and see the next raffles.',
    ].join('\n'),
    openButton: true,
    audience: { type: 'all' },
    refType: 'raffle',
    refId: raffle.id,
    adminId: null,
  })
  const button = openAppButton(ctx, 'See my win')
  for (const r of results) {
    const person = byId.get(r.userId)
    // No Telegram account: the bot cannot tell them (the web app's messaging will)
    if (!person || person.telegramId === null) continue
    const how =
      kind === 'raffs'
        ? `${r.raffs.toLocaleString('en-NG')} Raffs are already in your balance.`
        : `We will send it to ${escapeHtml(person.phone ?? 'the phone number on your account')} shortly, and tell you here when it is sent.${person.phone ? '' : ' Add your phone number in the app so we can send it.'}`
    await enqueue(tx, {
      userId: person.id,
      telegramId: person.telegramId,
      kind: 'raffle_won',
      text: [`<b>You won ${escapeHtml(r.label)}!</b>`, '', `The ${escapeHtml(raffle.prizeName)} raffle did not reach its entries, so it ran a consolation draw, and your ticket ${r.ticket} won.`, '', how].join('\n'),
      buttons: button ? [[button]] : null,
      dedupeKey: `won:${raffle.id}:c${r.position}`,
    })
  }
  return 'drawn'
}

type PrizeRow = typeof rafflePrizes.$inferSelect

async function drawWinners(ctx: AppContext, tx: Tx, raffle: RaffleRow, prizes: PrizeRow[], at: Date, allowed: Set<string> | null): Promise<void> {
  // A raffle opened before seeds existed and never committed (the commitment pass had not run): seed it now
  const late = !raffle.drawSeed
  const seed = raffle.drawSeed ?? newDrawSeed().seed
  const commitment = raffle.seedCommitment ?? sha256Hex(seed)
  const sold = raffle.entriesCount
  // Winner rules: a ticket whose owner does not meet them is passed over for the next in the seed's order;
  // places past the last ticket that may win go unawarded
  const ranges = await ticketRanges(tx, raffle.id)
  const { tickets, passed } = pickWinners(
    seed,
    raffle.id,
    sold,
    prizes.length,
    (ticket) => !allowed || allowed.has(rangeOf(ranges, ticket, raffle.id).userId),
    eligibleTickets(ranges, allowed),
  )
  const owners = tickets.map((ticket) => {
    const e = rangeOf(ranges, ticket, raffle.id)
    return { entryId: e.id, userId: e.userId }
  })

  // Raffle locked first, then users in id order (the global lock order); also read what the messages need
  const winnerIds = [...new Set(owners.map((o) => o.userId))].sort()
  const people = await tx
    .select({ id: users.id, telegramId: users.telegramId, username: users.username, fullName: users.fullName, tgFirstName: users.tgFirstName })
    .from(users)
    .where(sql`${users.id} = any(${sql.param(winnerIds)}::uuid[])`)
    .orderBy(asc(users.id))
    .for('update')
  const byId = new Map(people.map((p) => [p.id, p]))

  const results: { position: number; prizeItem: string; ticket: number; userId: string; name: string; raffs: number }[] = []
  for (const [i, prize] of prizes.entries()) {
    if (i >= tickets.length) break
    const ticket = tickets[i] as number
    const owner = owners[i] as { userId: string }
    const person = byId.get(owner.userId)
    if (!person) throw new Error(`winner ${owner.userId} not found`)
    const credit = prize.prizeType === 'raffs_credit' && prize.raffsValue > 0 ? prize.raffsValue : 0
    if (credit) {
      await post(tx, {
        userId: person.id,
        type: 'prize',
        raffs: credit,
        note: `Prize: ${prize.prizeItem} (${raffle.prizeName}, ticket ${ticket})`,
        referenceType: 'raffle_prize',
        referenceId: prize.id,
      })
    }
    await tx
      .update(rafflePrizes)
      .set({ winnerUserId: person.id, winnerTicket: ticket, fulfilmentStatus: credit ? 'delivered' : 'pending' })
      .where(eq(rafflePrizes.id, prize.id))
    results.push({ position: prize.position, prizeItem: prize.prizeItem, ticket, userId: person.id, name: publicName(person), raffs: credit })
  }

  // A promotion: what it lost against its cost is recorded as marketing cost, once
  const promo = raffle.plan?.promo
  const loss = promo && raffle.plan ? promoLoss(raffle.plan, sold, raffle.entryPriceRaffs) : null
  if (promo && loss && loss.lossNaira > 0) {
    await tx.insert(marketingCosts).values({
      raffleId: raffle.id,
      amountNaira: loss.lossNaira,
      costNaira: loss.costNaira,
      incomeNaira: loss.incomeNaira,
      sold,
      reason: promo.reason,
      approvedByAdminId: promo.byAdminId,
    })
  }
  const marketingNaira = loss?.lossNaira ?? 0

  await stopDrawReminders(tx, raffle.id, at)
  await tx
    .update(raffles)
    .set({
      status: 'drawn',
      drawnAt: at,
      drawSeed: seed,
      seedCommitment: commitment,
      ...(raffle.plan || passed.length ? { outcome: { type: 'prizes' as const, sold, ...(promo ? { marketingNaira } : {}), ...(passed.length ? { passed } : {}) } } : {}),
      updatedAt: sql`now()`,
    })
    .where(eq(raffles.id, raffle.id))
  await appendAudit(tx, {
    adminId: null,
    action: 'raffle.drawn',
    targetType: 'raffle',
    targetId: raffle.id,
    after: { sold, seed, commitment, committedLate: late, passed, unawarded: prizes.length - results.length, winners: results.map(({ position, ticket, userId }) => ({ position, ticket, userId })), ...(loss ? { promo: { ...loss, threshold: raffle.plan?.threshold } } : {}) },
  })

  // The bot: the whole board to the entrants and to everyone with new-raffle alerts on, and each winner their own message
  const total = prizes.length
  const board = [
    ...results.map((r) => `${prizeLabel(r.position, total)}: ${r.name} (ticket ${r.ticket}) wins ${r.prizeItem}`),
    ...prizes.slice(results.length).map((p) => `${prizeLabel(p.position, total)}: not won (no other ticket met the winner conditions)`),
  ]
  await createBroadcast(tx, {
    kind: 'raffle_drawn',
    title: `Winners: ${raffle.prizeName}`,
    text: [...board, '', `${sold.toLocaleString('en-NG')} tickets were in the draw. Open Raffle Win to watch it and see the next raffles.`].join('\n'),
    openButton: true,
    audience: { type: 'all' },
    refType: 'raffle',
    refId: raffle.id,
    adminId: null,
  })
  const button = openAppButton(ctx, 'See my win')
  for (const r of results) {
    const person = byId.get(r.userId)
    // No Telegram account: the bot cannot tell them (the web app's messaging will)
    if (!person || person.telegramId === null) continue
    const lines = [
      `<b>You won!</b> ${escapeHtml(r.prizeItem)} in the ${escapeHtml(raffle.prizeName)} raffle, with ticket ${r.ticket}.`,
      '',
      r.raffs
        ? `${r.raffs.toLocaleString('en-NG')} Raffs are already in your balance.`
        : 'We will contact you on your phone number to arrange collection at your motor park. Keep your phone on.',
    ]
    await enqueue(tx, {
      userId: person.id,
      telegramId: person.telegramId,
      kind: 'raffle_won',
      text: lines.join('\n'),
      buttons: button ? [[button]] : null,
      dedupeKey: `won:${raffle.id}:${r.position}`,
    })
  }
}
