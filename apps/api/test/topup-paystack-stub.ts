/**
 * A local stand-in for Paystack's API, for the top-up and payments tests. It
 * listens on 127.0.0.1 on a free port and the provider is pointed at it with
 * paystackTestHooks; no test ever reaches the real Paystack.
 *
 *   POST /transaction/initialize   remembers the order (amount, metadata) and
 *                                  answers a payment page address
 *   GET  /transaction/verify/:ref  'abandoned' until the test calls pay(), then
 *                                  a success built from the initialize call
 *                                  (any field can be overridden)
 *   GET  /balance                  one NGN balance
 *
 * Every call must carry the expected secret key, or it answers 401.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface StubTransaction {
  id: number
  status: string
  reference: string
  amount: number
  currency: string
  paid_at: string | null
  channel: string | null
  domain: string
  fees: number | null
  metadata: unknown
}

export interface InitializeCall {
  email: string
  amount: number
  currency: string
  reference: string
  callback_url: string
  channels?: string[]
  metadata: { userId?: string; orderId?: string }
}

export class PaystackStub {
  url = ''
  readonly secretKey: string
  /** Every initialize body, by reference */
  readonly initialized = new Map<string, InitializeCall>()
  /** What verify answers, by reference (set by pay() or answer()) */
  readonly transactions = new Map<string, StubTransaction>()
  /** How many verify calls each reference had */
  readonly verifyCalls = new Map<string, number>()
  /** Every request: method and path */
  readonly calls: { method: string; path: string }[] = []
  /** The next initialize calls fail: a status code, or 'hang' (never answers) */
  failInitialize: (number | 'hang')[] = []
  /** Verify answers 500 for these references */
  readonly verifyDown = new Set<string>()
  /** Verify answers this HTTP status for a reference (401 as after a rolled key, 400 as for an unknown reference) */
  readonly verifyFails = new Map<string, number>()
  /** Runs before verify answers: lets a test change the database while a verify is in flight */
  beforeVerify: ((reference: string) => Promise<void>) | null = null
  private server: Server | null = null
  private seq = 1000

  constructor(secretKey: string) {
    this.secretKey = secretKey
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      void this.handle(req).then(
        ({ status, body }) => {
          if (status === 0) return // 'hang': the client times out
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        },
        (error: unknown) => {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ status: false, message: String(error) }))
        },
      )
    })
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this
  }

  async stop(): Promise<void> {
    const s = this.server
    if (!s) return
    s.closeAllConnections()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }

  /** The payment for this reference succeeded, as the initialize call asked, unless overridden */
  pay(reference: string, over: Partial<StubTransaction> = {}): StubTransaction {
    const init = this.initialized.get(reference)
    const tx: StubTransaction = {
      id: (this.seq += 1),
      status: 'success',
      reference,
      amount: init?.amount ?? 100_000,
      currency: 'NGN',
      paid_at: new Date().toISOString(),
      channel: init?.channels?.[0] ?? 'card',
      domain: 'test',
      fees: init ? Math.min(200_000, Math.round(init.amount * 0.015)) : 1_500,
      metadata: init?.metadata ?? {},
      ...over,
    }
    this.transactions.set(reference, tx)
    return tx
  }

  /** Set exactly what verify answers for a reference */
  answer(reference: string, tx: Partial<StubTransaction>): void {
    this.transactions.set(reference, { ...this.pay(reference), ...tx })
  }

  verifyCount(reference: string): number {
    return this.verifyCalls.get(reference) ?? 0
  }

  private async handle(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const path = (req.url ?? '').split('?')[0] ?? ''
    this.calls.push({ method: req.method ?? '', path })
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    if (req.headers.authorization !== `Bearer ${this.secretKey}`) return { status: 401, body: { status: false, message: 'Invalid key' } }

    if (req.method === 'POST' && path === '/transaction/initialize') {
      const fail = this.failInitialize.shift()
      if (fail === 'hang') return { status: 0, body: null }
      if (typeof fail === 'number') return { status: fail, body: { status: false, message: 'Something went wrong' } }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as InitializeCall
      this.initialized.set(body.reference, body)
      const access = `acc_${body.reference.slice(3, 15)}`
      return { status: 200, body: { status: true, message: 'Authorization URL created', data: { authorization_url: `https://checkout.paystack.test/${access}`, access_code: access, reference: body.reference } } }
    }

    const verify = /^\/transaction\/verify\/(.+)$/.exec(path)
    if (req.method === 'GET' && verify) {
      const reference = decodeURIComponent(verify[1]!)
      this.verifyCalls.set(reference, this.verifyCount(reference) + 1)
      if (this.beforeVerify) await this.beforeVerify(reference)
      if (this.verifyDown.has(reference)) return { status: 500, body: { status: false, message: 'Down' } }
      const fails = this.verifyFails.get(reference)
      if (fails) return { status: fails, body: { status: false, message: 'Refused' } }
      const tx = this.transactions.get(reference)
      if (tx) return { status: 200, body: { status: true, message: 'Verification successful', data: tx } }
      const init = this.initialized.get(reference)
      if (init) {
        return {
          status: 200,
          body: { status: true, message: 'Verification successful', data: { id: 1, status: 'abandoned', reference, amount: init.amount, currency: 'NGN', paid_at: null, channel: null, domain: 'test', fees: null, metadata: init.metadata } },
        }
      }
      return { status: 400, body: { status: false, message: 'Transaction reference not found' } }
    }

    if (req.method === 'GET' && path === '/balance') return { status: 200, body: { status: true, data: [{ currency: 'NGN', balance: 1_234_500 }] } }
    return { status: 404, body: { status: false, message: 'Not found' } }
  }
}
