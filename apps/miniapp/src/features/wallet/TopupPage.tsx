import { motion } from 'framer-motion'
import { Check, CreditCard, Landmark, Lock, Mail, RefreshCw, Smartphone, Ticket } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { topupQuote, type TopupMethod } from '@raffwin/shared'
import type { TopupOptions } from '@raffwin/shared/topup'
import { getTopupOptions, startTopup } from '@/api/topup'
import { isApiError } from '@/api/errors'
import { popIn, staggerContainer } from '@/components/motion'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Chip } from '@/components/ui/Chip'
import { cn } from '@/components/ui/cn'
import { EmptyState } from '@/components/ui/EmptyState'
import { Field, Input } from '@/components/ui/Field'
import { PageHeader } from '@/components/ui/PageHeader'
import { RaffsCoin } from '@/components/ui/RaffsCoin'
import { useBusy } from '@/features/auth/form'
import { NO_PROBLEM, readProblem, type Problem } from '@/features/auth/problems'
import { FormNotice } from '@/features/auth/ui'
import { ContactFlow } from '@/features/phone/ContactFlow'
import { useNow } from '@/hooks/useNow'
import { useNowAt } from '@/hooks/useNowAt'
import { formatCountdown, formatInt, formatNaira, formatRateValue } from '@/services/format'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'
import { EMAIL_STEP, afterEmailConfirmed, confirmAndPayLabel, emailStepProblem, showsEmailStep } from './topupEmail'
import { amountCovering, readPendingTopup, rememberPendingTopup, rememberTopupOptions, safeReturn, termsOf } from './topupState'
import { newKey } from '@/services/ids'

/** "Other amount" is its own choice beside the package tiles */
const OTHER = 'other' as const
type Choice = number | typeof OTHER | null

const METHOD_INFO: Record<TopupMethod, { label: string; detail: string; icon: ReactNode }> = {
  transfer: { label: 'Bank transfer', detail: 'Paystack shows an account number to send the money to from your bank app.', icon: <Landmark size={20} /> },
  card: { label: 'Card', detail: 'Pay with your debit card on Paystack.', icon: <CreditCard size={20} /> },
  other: { label: 'Other ways', detail: 'USSD, your bank app and the other ways Paystack offers.', icon: <Smartphone size={20} /> },
}

type Load = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; options: TopupOptions }

/**
 * /wallet/topup: buying Raffs with Paystack (docs/WEB-APP-SPEC.md 5.3, 8.2.5,
 * 8.2.6). This hour's price with its countdown, the packages from the server,
 * "Other amount" with a live "You get N Raffs" line, how to pay, and one Pay
 * button that names the total. The Raffs shown come from the same integer
 * maths the server credits with (topupQuote in @raffwin/shared).
 *
 * Money rules: every press of Pay sends a new idempotency key (the busy guard
 * stops a double press); a price that turned while the player was choosing
 * answers RATE_EXPIRED, and the screen reloads the price and keeps the
 * player's choice, so they press Pay again knowingly.
 *
 * ?need=<raffs> (from the entry sheet) preselects an amount that covers the
 * shortfall; ?return=<path> is where "Back" goes once the Raffs arrive.
 *
 * A player with no confirmed email (options.needsEmail) sees "Confirm your
 * email" in place of Pay (8.2.9): the address and their password, then the
 * code sent to it, through the same contact-change routes as Settings. Once
 * it is confirmed the options are read again and the payment starts with the
 * amount and way to pay already chosen. Paystack is never given a made-up
 * address.
 */
export function TopupPage() {
  const [params] = useSearchParams()
  const userId = useAppStore((s) => s.profile?.id ?? null)
  const canRedeem = useAppStore((s) => s.features.vouchers)
  const need = Number(params.get('need') ?? '') || 0
  const returnTo = safeReturn(params.get('return'))

  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [choice, setChoice] = useState<Choice>(null)
  const [otherRaw, setOtherRaw] = useState('')
  const [otherTouched, setOtherTouched] = useState(false)
  const [method, setMethod] = useState<TopupMethod | null>(null)
  const [problem, setProblem] = useState<Problem>(NO_PROBLEM)
  const [priceNotice, setPriceNotice] = useState<string | null>(null)
  const [leaving, setLeaving] = useState(false)
  const { busy, run } = useBusy()
  // Preselect once per visit (the first options), never over a choice the player made
  const preselected = useRef(false)
  const [pending, setPending] = useState(readPendingTopup)

  const fetchOptions = useCallback(async () => {
    try {
      const options = await getTopupOptions()
      if (userId) rememberTopupOptions(userId, options)
      setLoad({ state: 'ready', options })
      return options
    } catch (error) {
      console.warn('[topup] could not load the options', error)
      setLoad({ state: 'error', message: readProblem(error).message ?? 'Could not load the prices. Check your connection and try again.' })
      return null
    }
  }, [userId])

  useEffect(() => {
    void fetchOptions()
  }, [fetchOptions])

  // Back from Paystack: browsers restore this page from the back/forward cache exactly as it was left,
  // with the Pay button still "Opening Paystack". Make it usable again, show the payment just started,
  // and fetch the price again (the hour may have turned meanwhile).
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      setLeaving(false)
      setPending(readPendingTopup())
      void fetchOptions()
    }
    window.addEventListener('pageshow', onShow)
    return () => window.removeEventListener('pageshow', onShow)
  }, [fetchOptions])

  const options = load.state === 'ready' ? load.options : null
  const terms = useMemo(() => (options ? termsOf(options) : null), [options])

  // Smart defaults: the amount that covers the entry the player came from, and the most used way to pay
  useEffect(() => {
    if (!options || preselected.current) return
    preselected.current = true
    setMethod(options.methods.includes('transfer') ? 'transfer' : (options.methods[0] ?? null))
    const covering = need > 0 && terms ? amountCovering(need, terms) : null
    if (covering?.packageNaira) setChoice(covering.packageNaira)
    else if (covering) {
      setChoice(OTHER)
      setOtherRaw(String(covering.naira))
    }
  }, [options, terms, need])

  // The hour turning: fetch the new price once, and keep the player's choice. The page re-renders
  // only at that moment; the countdown ticks by itself (PriceBar).
  const validUntil = options ? Date.parse(options.rate.validUntil) : 0
  const now = useNowAt([validUntil])
  const expired = !!options && now >= validUntil
  const refetching = useRef(false)
  useEffect(() => {
    if (!expired || refetching.current) return
    refetching.current = true
    void fetchOptions().then((next) => {
      refetching.current = false
      if (next) setPriceNotice('A new hour started, so the price changed. Check the amount you get before you pay.')
    })
  }, [expired, fetchOptions])

  const naira = choice === OTHER ? Number(otherRaw) : (choice ?? 0)
  const quote = terms && choice !== null && (choice !== OTHER || otherRaw !== '') ? topupQuote(naira, terms) : null
  const otherError = choice === OTHER && otherTouched && quote && !quote.ok ? quote.message : null
  const amountError = problem.fields.naira ?? otherError
  const ready = !!options && !!quote?.ok && !!method && !expired
  const emailStep = !!options && showsEmailStep(options)

  /** Starts the payment at the price in `o` (the options just read, after an email was confirmed) */
  const payWith = (o: TopupOptions) =>
    run(async () => {
      const q = choice !== null && (choice !== OTHER || otherRaw !== '') ? topupQuote(naira, termsOf(o)) : null
      if (!q?.ok || !method) {
        setOtherTouched(true)
        return
      }
      setProblem(NO_PROBLEM)
      setPriceNotice(null)
      try {
        // A new key for every press (8.2.6): a failed start never blocks the next try
        const started = await startTopup({ naira: q.naira, method, idempotencyKey: newKey(), rateId: o.rate.id })
        rememberPendingTopup({ reference: started.reference, naira: started.naira, raffs: started.raffs, returnTo, startedAt: Date.now() })
        setLeaving(true)
        sound.play('whoosh')
        window.location.assign(started.authorizationUrl)
      } catch (error) {
        sound.play('error')
        haptics.notify('error')
        if (isApiError(error, 'RATE_EXPIRED')) {
          // Nothing was started: show the new price, keep the amount and the way to pay
          setPriceNotice(error.message)
          await fetchOptions()
          return
        }
        if (isApiError(error, 'EMAIL_REQUIRED')) {
          // Nothing was started: read the options again so the email step shows, and say why
          await fetchOptions()
          setProblem(readProblem(error))
          return
        }
        setProblem(readProblem(error, ['naira']))
      }
    })

  const pay = () => {
    if (!options) return
    void payWith(options)
  }

  /** The email is confirmed and saved on the account: read the options again, then pay at once when the player has chosen */
  const continueAfterEmail = async () => {
    setProblem(NO_PROBLEM)
    const shownRateId = options?.rate.id ?? null
    const fresh = await fetchOptions()
    const next = afterEmailConfirmed(fresh, { chosen: ready, shownRateId })
    if (next === 'pay' && fresh) {
      await payWith(fresh)
      return
    }
    if (next === 'choose' && fresh && ready && fresh.rate.id !== shownRateId) {
      setPriceNotice('Your email is confirmed. A new hour started, so the price changed. Check the amount you get, then press Pay.')
    }
  }

  if (load.state === 'loading') return <TopupSkeleton />

  if (load.state === 'error') {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Add Raffs" back="/wallet" />
        <div className="surface flex flex-col items-start gap-3 rounded-card p-4">
          <p className="text-[14px] text-coral">{load.message}</p>
          <BouncyButton variant="secondary" icon={<RefreshCw size={16} />} onClick={() => { setLoad({ state: 'loading' }); void fetchOptions() }}>
            Try again
          </BouncyButton>
        </div>
      </div>
    )
  }

  const o = load.options
  if (!o.enabled) {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Add Raffs" back="/wallet" />
        <EmptyState
          icon={<Lock size={26} />}
          title="Buying Raffs is not available right now"
          body={canRedeem ? 'You can still add Raffs with a voucher code in your wallet.' : 'Try again later.'}
          action={
            canRedeem ? (
              <Link to="/wallet" className="tap inline-flex items-center rounded-pill bg-white/8 px-4 text-[14px] font-bold">
                Go to my wallet
              </Link>
            ) : undefined
          }
        />
      </div>
    )
  }

  const priceText = formatRateValue(o.rate.nairaPerRaffKobo / 100)

  return (
    <motion.div variants={staggerContainer} initial="hidden" animate="show" className="flex flex-col gap-4 pb-6">
      <PageHeader title="Add Raffs" subtitle="Pay with Paystack. Your Raffs arrive in your balance." back={returnTo ?? '/wallet'} />

      {pending && (
        <motion.div variants={popIn} className="surface flex items-center gap-3 rounded-card p-3 text-[13px]">
          <p className="min-w-0 flex-1 text-mist">
            You started a payment of <span className="nums font-bold text-cloud">{formatNaira(pending.naira)}</span>. Did you finish it?
          </p>
          <Link to={`/wallet/topup/done?reference=${pending.reference}`} className="tap flex shrink-0 items-center px-2 font-bold text-sun underline underline-offset-4">
            Check it
          </Link>
        </motion.div>
      )}

      {/* This hour's price: the countdown says how long the amounts below hold */}
      <motion.section variants={popIn} className="flex items-center justify-between gap-3 rounded-card border border-sun/30 bg-sun/10 px-4 py-3">
        <p className="flex items-center gap-2 text-[14px] font-bold text-sun">
          <RaffsCoin size={18} />
          <span className="nums">1 Raff = {priceText}</span>
        </p>
        <PriceCountdown until={validUntil} expired={expired} />
      </motion.section>

      {priceNotice && <FormNotice tone="info">{priceNotice}</FormNotice>}

      <motion.section variants={popIn} className="flex flex-col gap-2">
        <h2 id="topup-amount" className="px-1 text-[15px] font-bold">
          How much?
        </h2>
        <div role="radiogroup" aria-labelledby="topup-amount" className="grid grid-cols-2 gap-2">
          {o.packages.map((p) => {
            const q = topupQuote(p.naira, termsOf(o))
            const selected = choice === p.naira
            return (
              <button
                key={`${p.naira}-${p.bonusPercent}`}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => {
                  sound.play('click')
                  haptics.select()
                  setChoice(p.naira)
                  setProblem(NO_PROBLEM)
                }}
                className={cn(
                  'tap relative flex flex-col items-start gap-1 rounded-2xl border p-3 text-left transition-colors',
                  selected ? 'border-sun bg-sun/10' : 'border-white/10 bg-white/5 hover:border-white/25',
                )}
              >
                {p.label && (
                  <Chip tone="magenta" className="absolute -top-2 right-2 text-[11px]">
                    {p.label}
                  </Chip>
                )}
                <span className="nums font-display text-[20px] font-extrabold">{formatNaira(p.naira)}</span>
                {q.ok ? (
                  <>
                    <span className="flex items-center gap-1 text-[13px] font-semibold text-cloud">
                      <RaffsCoin size={13} /> <span className="nums">{formatInt(q.raffs)}</span> Raffs
                    </span>
                    {q.bonusRaffs > 0 && (
                      <span className="nums text-[12px] font-bold text-mint">
                        includes {formatInt(q.bonusRaffs)} bonus ({q.bonusPercent}%)
                      </span>
                    )}
                  </>
                ) : (
                  <span className="text-[12px] text-haze">{q.message}</span>
                )}
                {selected && <Check size={16} strokeWidth={3} className="absolute bottom-3 right-3 text-sun" aria-hidden />}
              </button>
            )
          })}
          <button
            type="button"
            role="radio"
            aria-checked={choice === OTHER}
            onClick={() => {
              sound.play('click')
              haptics.select()
              setChoice(OTHER)
              setProblem(NO_PROBLEM)
            }}
            className={cn(
              'tap flex flex-col items-start justify-center gap-1 rounded-2xl border p-3 text-left transition-colors',
              o.packages.length % 2 === 0 && 'col-span-2',
              choice === OTHER ? 'border-sun bg-sun/10' : 'border-white/10 bg-white/5 hover:border-white/25',
            )}
          >
            <span className="font-display text-[17px] font-extrabold">Other amount</span>
            <span className="nums text-[12px] text-haze">
              {formatNaira(o.minNaira)} to {formatNaira(o.maxNaira)}
            </span>
          </button>
        </div>

        {choice === OTHER && (
          <Field
            label="Amount in naira"
            htmlFor="topup-other"
            className="mt-2"
            error={amountError}
            success={
              quote?.ok ? (
                <>
                  You get <span className="nums">{formatInt(quote.raffs)}</span> Raffs
                  {quote.bonusRaffs > 0 ? `, including ${formatInt(quote.bonusRaffs)} bonus` : ''}
                </>
              ) : null
            }
          >
            <Input
              id="topup-other"
              inputMode="numeric"
              autoComplete="off"
              leading="₦"
              placeholder={String(o.minNaira)}
              value={otherRaw}
              autoFocus={!otherRaw}
              invalid={!!amountError}
              onBlur={() => setOtherTouched(true)}
              onChange={(e) => {
                // Whole naira only: digits, no separators (the line under the field shows the formatted amount)
                setOtherRaw(e.target.value.replace(/\D/g, '').replace(/^0+/, '').slice(0, 9))
                setProblem(NO_PROBLEM)
              }}
            />
          </Field>
        )}
        {choice !== OTHER && amountError && <p className="px-1 text-[13px] font-medium text-coral">{amountError}</p>}
      </motion.section>

      <motion.section variants={popIn} className="flex flex-col gap-2">
        <h2 id="topup-method" className="px-1 text-[15px] font-bold">
          How do you want to pay?
        </h2>
        <div role="radiogroup" aria-labelledby="topup-method" className="flex flex-col gap-2">
          {o.methods.map((m) => {
            const info = METHOD_INFO[m]
            const selected = method === m
            return (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => {
                  sound.play('click')
                  haptics.select()
                  setMethod(m)
                }}
                className={cn(
                  'tap flex items-center gap-3 rounded-2xl border p-3 text-left transition-colors',
                  selected ? 'border-sun bg-sun/10' : 'border-white/10 bg-white/5 hover:border-white/25',
                )}
              >
                <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-xl', selected ? 'bg-sun/20 text-sun' : 'bg-white/8 text-mist')}>{info.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-bold">{info.label}</span>
                  <span className="block text-[12.5px] text-haze">{info.detail}</span>
                </span>
                <span
                  aria-hidden
                  className={cn('flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2', selected ? 'border-sun bg-sun text-ink' : 'border-white/25')}
                >
                  {selected && <Check size={12} strokeWidth={3} />}
                </span>
              </button>
            )
          })}
        </div>
      </motion.section>

      <motion.section variants={popIn} className="flex flex-col gap-3">
        {quote?.ok && (
          <div className="flex items-center justify-between rounded-2xl bg-white/5 px-4 py-3 text-[14px]">
            <span className="text-mist">You get</span>
            <span className="flex items-center gap-1.5 font-extrabold">
              <RaffsCoin size={16} />
              <span className="nums">{formatInt(quote.raffs)}</span> Raffs
            </span>
          </div>
        )}
        {problem.message && <FormNotice>{problem.message}</FormNotice>}
        {emailStep ? (
          // No confirmed email yet: confirm one here, once, in place of Pay (8.2.9)
          <section aria-labelledby="topup-email" className="surface flex flex-col gap-3 rounded-card p-4">
            <h2 id="topup-email" className="flex items-center gap-2 text-[15px] font-bold">
              <Mail size={18} className="text-sun" aria-hidden />
              {EMAIL_STEP.title}
            </h2>
            <ContactFlow
              kind="email"
              allowSwitch={false}
              showReasons={false}
              reason={EMAIL_STEP.why}
              sendLabel={EMAIL_STEP.sendLabel}
              verifyLabel={confirmAndPayLabel(ready && quote?.ok ? quote.naira : null)}
              showSaved={false}
              mapProblem={emailStepProblem}
              onSaved={() => void continueAfterEmail()}
              savedLabel="Continue"
              onSavedClick={() => void fetchOptions()}
            />
          </section>
        ) : (
          <BouncyButton size="lg" block pulse={ready} loading={busy || leaving} disabled={!ready || busy || leaving} onClick={pay}>
            {leaving ? 'Opening Paystack' : quote?.ok ? `Pay ${formatNaira(quote.naira)}` : 'Choose an amount'}
          </BouncyButton>
        )}
        <p className="flex items-start justify-center gap-1.5 text-center text-[12.5px] text-haze">
          <Lock size={13} className="mt-0.5 shrink-0" aria-hidden />
          {quote?.ok ? `You pay exactly ${formatNaira(quote.naira)}, with no fees added. ` : 'No fees are added to the amount. '}
          Payment is handled by Paystack; Raffle Win never sees your card or bank details.
        </p>
        {canRedeem && (
          <Link to="/wallet" className="tap flex items-center justify-center gap-1.5 text-[13px] font-semibold text-mist underline underline-offset-4">
            <Ticket size={14} aria-hidden /> Have a voucher code? Redeem it in your wallet
          </Link>
        )}
      </motion.section>
    </motion.div>
  )
}

/** "New price in 12:34"; only this ticks every second, not the whole screen */
function PriceCountdown({ until, expired }: { until: number; expired: boolean }) {
  const now = useNow(1000)
  return <p className="nums text-[12.5px] font-semibold text-mist">{expired || now >= until ? 'Updating the price' : `New price in ${formatCountdown(until - now)}`}</p>
}

/** The screen's shape while the price loads, so nothing jumps when it arrives */
function TopupSkeleton() {
  return (
    <div className="flex flex-col gap-4" role="status" aria-label="Loading prices">
      <PageHeader title="Add Raffs" back="/wallet" />
      <div className="h-12 animate-pulse rounded-card bg-white/5" />
      <div className="grid grid-cols-2 gap-2">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-[92px] animate-pulse rounded-2xl bg-white/5" />
        ))}
      </div>
      <div className="h-16 animate-pulse rounded-2xl bg-white/5" />
      <div className="h-16 animate-pulse rounded-2xl bg-white/5" />
      <div className="h-14 animate-pulse rounded-pill bg-white/5" />
    </div>
  )
}
