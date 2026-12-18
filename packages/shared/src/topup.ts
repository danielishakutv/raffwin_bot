/**
 * Buying Raffs inside the app (docs/WEB-APP-SPEC.md section 2 and 8.2): the
 * request bodies and response shapes of /v1/topup. Import from
 * '@raffwin/shared/topup'. The arithmetic and the order states live in
 * topup-math.ts (no zod) and are re-exported here.
 *
 * Money in these shapes: whole naira for what the player pays, kobo per Raff
 * for the price. Times are ISO strings.
 */
import { z } from 'zod'
import { TOPUP_METHODS, isTopupReference, type TopupMethod, type TopupOrderStatus, type TopupPackage } from './topup-math'

export * from './topup-math'

/** POST /v1/topup */
export const topupBody = z.object({
  /** Whole naira, between the options' minNaira and maxNaira */
  naira: z.number().int('Enter a whole amount in naira').min(1).max(10_000_000),
  method: z.enum(TOPUP_METHODS),
  /** One per press of Pay. After a failure the client makes a new one. */
  idempotencyKey: z.string().uuid(),
  /** The rate id the price on screen came from; 409 RATE_EXPIRED when the hour has turned */
  rateId: z.string().uuid(),
})
export type TopupBody = z.infer<typeof topupBody>

/** GET /v1/topup/:reference: RAFF-<32 upper-case hex>, or rw_<32 lower-case hex> for an order made before the prefix changed */
export const topupReferenceParam = z.string().refine(isTopupReference, 'Not a payment reference')

/** GET /v1/topup/options */
export interface TopupOptions {
  /** False when Paystack is not usable (no key, wrong kind of key for this environment, no public address) or feature `topup` is off */
  enabled: boolean
  /**
   * True while this player has no confirmed email. Paystack is given the
   * player's own confirmed email and nothing else, so the screen asks for one
   * (a code to the address, saved on the account) before Pay; POST /v1/topup
   * answers 409 EMAIL_REQUIRED meanwhile.
   */
  needsEmail: boolean
  /** This hour's price. validUntil is when the next hour's price takes over. */
  rate: { id: string; nairaPerRaffKobo: number; validUntil: string }
  packages: TopupPackage[]
  minNaira: number
  maxNaira: number
  methods: TopupMethod[]
}

/** POST /v1/topup -> 201 */
export interface TopupStarted {
  reference: string
  /** Paystack's payment page: location.assign() it */
  authorizationUrl: string
  naira: number
  /** Base plus bonus */
  raffs: number
  bonusRaffs: number
  /** A payment after this moment is checked by a person before any Raffs are credited */
  payBy: string
}

/** GET /v1/topup/:reference (own orders only); polled every 3 s by the "payment done" screen */
export interface TopupStatus {
  status: TopupOrderStatus
  naira: number
  raffs: number
  bonusRaffs: number
  creditedAt: string | null
  /** One sentence for the player about where the order stands */
  message: string
  /** The balance after the credit, once credited; null before */
  balance: number | null
}

/** Texts of the "payment done" screen that the server and the client both use */
export const TOPUP_MESSAGES = {
  confirming: 'We are confirming your payment.',
  credited: 'Your Raffs are in your balance.',
  review: 'We received a payment for this order and a person is checking it. Nothing more is needed from you; quote this reference if you write to us.',
  not_received: 'We have not received a payment for this order. If you did pay, your Raffs arrive by themselves; quote this reference.',
  refunded: 'This payment was refunded.',
  rateExpired: 'The price changed. Check the new amount and press Pay again.',
  cannotStart: 'The payment could not start. Try again in a minute.',
  emailRequired: 'Confirm your email first. Paystack sends your receipt there.',
} as const
