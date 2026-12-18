/**
 * What the top-up and payments tests share: a schema of their own (the one
 * Paystack row in `integrations` must not reach other files), the app with a
 * public address, a Paystack key saved through the real integrations service,
 * the local Paystack stub, and small helpers to start, pay and settle orders.
 *
 * The key is an sk_live_ one: the test environment accepts either kind, and a
 * live key also lets one test run settle as production would.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, expect } from 'vitest'
import type { TopupOptions, TopupStarted } from '@raffwin/shared/topup'
import { hashPassword } from '../src/admin/session'
import { adminUsers, paymentOrders, users, type PaymentOrderRow } from '../src/db/schema'
import { paystackSignature, paystackTestHooks } from '../src/providers/paystack'
import { saveIntegration } from '../src/services/integrations'
import { reconcileOnce } from '../src/services/topup/loop'
import { webhookWorkSettled } from '../src/http/paystack-webhook'
import type { Member } from './fixtures'
import { isolatedSchema, testApp, telegramId } from './helpers'
import { PaystackStub } from './topup-paystack-stub'

export const APP_URL = 'https://app.raffwin.test/'

export async function topupHarness(label: string) {
  const schema = await isolatedSchema(label)
  const app = testApp({ PUBLIC_APP_URL: APP_URL }, { schema })
  const { ctx, http, db } = app
  const secretKey = `sk_live_${randomBytes(20).toString('hex')}`
  const stub = await new PaystackStub(secretKey).start()
  paystackTestHooks.setBaseUrl(stub.url)
  afterAll(async () => {
    paystackTestHooks.setBaseUrl(null)
    paystackTestHooks.setTimeoutMs(null)
    await stub.stop()
  })

  const tg = telegramId()
  const [owner] = await db
    .insert(adminUsers)
    .values({ telegramId: tg, telegramUsername: `own${tg}`, username: `own_${tg}`, name: 'Owner', role: 'super_admin', passwordHash: await hashPassword('pw') })
    .returning({ id: adminUsers.id })
  await saveIntegration(ctx, owner!.id, 'paystack', { secrets: { secretKey }, enabled: true }, { ipHash: null, userAgent: 'vitest', requestId: randomUUID(), route: 'test setup' })

  /** This hour's options as the player sees them */
  async function options(m: Pick<Member<number | null>, 'get'>): Promise<TopupOptions> {
    const res = await m.get('/v1/topup/options')
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    return res.body as TopupOptions
  }

  /** Starts a top-up and expects it to start */
  async function start(m: Pick<Member<number | null>, 'get' | 'post'>, naira: number, method: 'transfer' | 'card' | 'other' = 'card', key: string = randomUUID()): Promise<TopupStarted & { order: PaymentOrderRow }> {
    const { rate } = await options(m)
    const res = await m.post('/v1/topup', { naira, method, idempotencyKey: key, rateId: rate.id })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return { ...(res.body as TopupStarted), order: await orderOf(res.body.reference) }
  }

  async function orderOf(reference: string): Promise<PaymentOrderRow> {
    const [o] = await db.select().from(paymentOrders).where(eq(paymentOrders.reference, reference))
    if (!o) throw new Error(`no order ${reference}`)
    return o
  }

  /** A signed webhook delivery; waits for the work done after the answer */
  async function webhook(event: string, data: Record<string, unknown>, opts: { key?: string; raw?: string } = {}) {
    const raw = opts.raw ?? JSON.stringify({ event, data })
    const res = await http
      .post('/paystack/webhook')
      .set('content-type', 'application/json')
      .set('x-paystack-signature', paystackSignature(raw, opts.key ?? secretKey))
      .send(raw)
    await webhookWorkSettled()
    return res
  }

  /** Reconcile passes until `done` holds for the order (leftover orders of other tests share the batch) */
  async function reconcileUntil(reference: string, done: (o: PaymentOrderRow) => boolean, passes = 15): Promise<PaymentOrderRow> {
    for (let i = 0; i < passes; i++) {
      await reconcileOnce(ctx)
      const o = await orderOf(reference)
      if (done(o)) return o
      // The loop skips orders checked in the last 30 s: let the clock move past that
      app.clock.advance(31)
    }
    throw new Error(`order ${reference} never reached the expected state`)
  }

  const ordersOf = (userId: string) => db.select().from(paymentOrders).where(and(eq(paymentOrders.userId, userId)))

  /**
   * A verified email on an account made without one (a Telegram member), as a
   * confirmed contact change leaves it: Paystack is only ever given a verified email.
   */
  async function giveEmail(userId: string): Promise<string> {
    const address = `payer.${randomUUID().slice(0, 8)}@example.com`
    await db.update(users).set({ email: address, emailVerifiedAt: new Date(ctx.now()) }).where(eq(users.id, userId))
    return address
  }

  return { ...app, schema, stub, secretKey, ownerId: owner!.id, options, start, orderOf, webhook, reconcileUntil, ordersOf, giveEmail }
}
