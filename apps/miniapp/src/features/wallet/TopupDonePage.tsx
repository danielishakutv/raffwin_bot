import { CheckCircle2, Clock, Copy, Hourglass, SearchX, Undo2, XCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { isTopupReference, topupOutcome, type TopupOutcome } from '@raffwin/shared'
import { TOPUP_MESSAGES, type TopupStatus } from '@raffwin/shared/topup'
import { getTopupStatus } from '@/api/topup'
import { isApiError } from '@/api/errors'
import { BalanceAmount } from '@/components/ui/Balance'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { cn } from '@/components/ui/cn'
import { PageHeader } from '@/components/ui/PageHeader'
import { RaffsCoin } from '@/components/ui/RaffsCoin'
import { Spinner } from '@/components/ui/Spinner'
import { toast } from '@/components/ui/toastStore'
import { celebrate } from '@/services/confetti'
import { formatInt, formatNaira } from '@/services/format'
import { haptics } from '@/services/haptics'
import { copy } from '@/services/platform'
import { sound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'
import { forgetPendingTopup, readPendingTopup } from './topupState'

/** Spec 5.3: every 3 s, for up to 3 minutes; after that the page says it is taking longer */
const POLL_MS = 3000
const WATCH_MS = 3 * 60 * 1000

type View =
  | { name: 'checking' }
  | { name: 'status'; status: TopupStatus; outcome: TopupOutcome }
  | { name: 'missing' }
  | { name: 'unknown'; message: string }

/**
 * /wallet/topup/done: where Paystack sends the player back (?reference=, also
 * ?trxref=). The order is read from the server every 3 s while it is still
 * being confirmed; the Raffs are credited by the server (webhook, this poll or
 * the reconcile loop), never by this page, so leaving it early loses nothing.
 *
 * States: confirming; credited (coin burst, the new balance); taking longer
 * than usual (the Raffs arrive by themselves, with the reference to quote);
 * being checked by a person (flagged); not received (failed or abandoned, the
 * wording of spec 8.2.10); refunded. A page opened with no reference falls
 * back to the payment last started on this device.
 */
export function TopupDonePage() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const pending = useRef(readPendingTopup()).current
  const given = params.get('reference') ?? params.get('trxref')
  const reference = isTopupReference(given) ? given : !given ? (pending?.reference ?? null) : null
  const returnTo = pending && pending.reference === reference ? pending.returnTo : null

  const [view, setView] = useState<View>(reference ? { name: 'checking' } : { name: 'missing' })
  const [slow, setSlow] = useState(false)
  const [netTrouble, setNetTrouble] = useState(false)
  // Restarted by "Check again": a fresh 3 minute watch
  const [watch, setWatch] = useState(0)
  const celebrated = useRef(false)

  const finish = useCallback((status: TopupStatus) => {
    const outcome = topupOutcome(status.status)
    setView({ name: 'status', status, outcome })
    if (outcome === 'confirming') return false
    if (reference) forgetPendingTopup(reference)
    if (outcome === 'credited' && !celebrated.current) {
      celebrated.current = true
      sound.play('fanfare')
      haptics.notify('success')
      celebrate()
      // The balance, the history line and the entry sheet all follow at once (the live poll would within seconds)
      useAppStore
        .getState()
        .refreshAll()
        .catch((error: unknown) => console.warn('[topup] could not reload after the credit; the live poll will catch up', error))
    }
    return true
  }, [reference])

  useEffect(() => {
    if (!reference) return
    let stopped = false
    let timer: number | undefined
    const startedAt = Date.now()
    let failures = 0
    setSlow(false)
    const tick = async () => {
      try {
        const status = await getTopupStatus(reference)
        failures = 0
        setNetTrouble(false)
        if (stopped) return
        if (finish(status)) return
      } catch (error) {
        if (stopped) return
        if (isApiError(error, 'NOT_FOUND')) {
          setView({ name: 'unknown', message: 'We could not find this payment on your account. If you paid from another account, sign in to that one.' })
          return
        }
        // Offline or a server hiccup: keep watching, and say so after a few misses
        failures += 1
        console.warn('[topup] could not read the payment status; trying again', error)
        if (failures >= 3) setNetTrouble(true)
      }
      if (Date.now() - startedAt >= WATCH_MS) {
        setSlow(true)
        return
      }
      timer = window.setTimeout(() => void tick(), POLL_MS)
    }
    void tick()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [reference, watch, finish])

  const backToRaffles = () => navigate(returnTo ?? '/raffles', { replace: true })

  if (view.name === 'missing') {
    return (
      <Frame>
        <Outcome icon={<SearchX size={40} />} tone="neutral" title="Which payment?" body="This page did not say which payment to check. If you just paid, your Raffs arrive in your balance by themselves." />
        <BouncyButton size="lg" block onClick={() => navigate('/wallet', { replace: true })}>
          Go to my wallet
        </BouncyButton>
      </Frame>
    )
  }

  if (view.name === 'unknown') {
    return (
      <Frame>
        <Outcome icon={<SearchX size={40} />} tone="neutral" title="Payment not found" body={view.message} />
        {reference && <ReferenceLine reference={reference} />}
        <BouncyButton size="lg" block onClick={() => navigate('/wallet', { replace: true })}>
          Go to my wallet
        </BouncyButton>
      </Frame>
    )
  }

  if (view.name === 'checking' || view.outcome === 'confirming') {
    const status = view.name === 'status' ? view.status : null
    if (slow) {
      return (
        <Frame>
          <Outcome
            icon={<Hourglass size={40} />}
            tone="sun"
            title="This is taking longer than usual"
            body="Your bank has not confirmed the payment yet. You can leave this page: once it is confirmed, your Raffs arrive in your balance by themselves. If you write to us, quote this reference."
          />
          {reference && <ReferenceLine reference={reference} />}
          <div className="flex flex-col gap-2">
            <BouncyButton size="lg" block onClick={() => setWatch((w) => w + 1)}>
              Check again
            </BouncyButton>
            <BouncyButton size="lg" block variant="secondary" sfx="click" onClick={backToRaffles}>
              {returnTo ? 'Back to the raffle' : 'Back to raffles'}
            </BouncyButton>
          </div>
        </Frame>
      )
    }
    return (
      <Frame>
        <div className="flex flex-col items-center gap-4 py-8 text-center" role="status" aria-live="polite">
          <span className="relative flex h-20 w-20 items-center justify-center">
            <span className="absolute inset-0 animate-ping rounded-full bg-sun/20 motion-reduce:animate-none" aria-hidden />
            <RaffsCoin size={56} />
          </span>
          <h2 className="text-[22px] font-bold">Confirming your payment</h2>
          <p className="max-w-[32ch] text-[14px] text-mist">
            {status ? (
              <>
                <span className="nums font-bold text-cloud">{formatNaira(status.naira)}</span> for <span className="nums font-bold text-cloud">{formatInt(status.raffs)}</span> Raffs.{' '}
              </>
            ) : null}
            {TOPUP_MESSAGES.confirming} This usually takes a few seconds.
          </p>
          <p className="flex items-center gap-2 text-[13px] text-haze">
            <Spinner className="h-4 w-4" /> {netTrouble ? 'Connection trouble. Still trying.' : 'Checking with Paystack'}
          </p>
        </div>
        {reference && <ReferenceLine reference={reference} />}
      </Frame>
    )
  }

  const { status, outcome } = view

  if (outcome === 'credited') {
    return (
      <Frame>
        <Outcome
          icon={<CheckCircle2 size={44} />}
          tone="mint"
          title={`${formatInt(status.raffs)} Raffs added`}
          body={
            <>
              {status.message || TOPUP_MESSAGES.credited}
              {status.bonusRaffs > 0 && ` That includes ${formatInt(status.bonusRaffs)} bonus Raffs.`}
            </>
          }
        />
        {status.balance !== null && (
          <div className="rounded-card bg-white/5 p-4 text-center">
            <p className="text-[12px] font-semibold text-mist">My balance now</p>
            <p className="mt-1 flex items-center justify-center gap-2 text-[30px] font-extrabold">
              <RaffsCoin size={24} />
              <BalanceAmount value={status.balance} />
            </p>
          </div>
        )}
        <div className="flex flex-col gap-2">
          <BouncyButton size="lg" block pulse onClick={backToRaffles}>
            {returnTo ? 'Back to the raffle' : 'Back to raffles'}
          </BouncyButton>
          <BouncyButton size="lg" block variant="secondary" sfx="click" onClick={() => navigate('/wallet', { replace: true })}>
            Go to my wallet
          </BouncyButton>
        </div>
      </Frame>
    )
  }

  if (outcome === 'review') {
    return (
      <Frame>
        <Outcome icon={<Clock size={40} />} tone="sun" title="Your payment is being checked" body={status.message || TOPUP_MESSAGES.review} />
        {reference && <ReferenceLine reference={reference} />}
        <BouncyButton size="lg" block variant="secondary" sfx="click" onClick={() => navigate('/wallet', { replace: true })}>
          Go to my wallet
        </BouncyButton>
      </Frame>
    )
  }

  if (outcome === 'refunded') {
    return (
      <Frame>
        <Outcome icon={<Undo2 size={40} />} tone="neutral" title="Payment refunded" body={status.message || TOPUP_MESSAGES.refunded} />
        {reference && <ReferenceLine reference={reference} />}
        <BouncyButton size="lg" block onClick={() => navigate('/wallet/topup', { replace: true })}>
          Start a new payment
        </BouncyButton>
      </Frame>
    )
  }

  // not_received: the payment page could not start, or a day went by without a payment (spec 8.2.10)
  return (
    <Frame>
      <Outcome icon={<XCircle size={40} />} tone="coral" title="No payment received" body={status.message || TOPUP_MESSAGES.not_received} />
      {reference && <ReferenceLine reference={reference} />}
      <div className="flex flex-col gap-2">
        <BouncyButton size="lg" block onClick={() => navigate(`/wallet/topup${returnTo ? `?return=${encodeURIComponent(returnTo)}` : ''}`, { replace: true })}>
          Try again
        </BouncyButton>
        <BouncyButton size="lg" block variant="secondary" sfx="click" onClick={() => navigate('/wallet', { replace: true })}>
          Go to my wallet
        </BouncyButton>
      </div>
    </Frame>
  )
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-5 pb-6">
      <PageHeader title="Payment" back="/wallet" />
      {children}
    </div>
  )
}

const TONES = {
  mint: 'bg-lagoon text-ink shadow-glow-mint',
  sun: 'bg-sun/15 text-sun',
  coral: 'bg-coral/15 text-coral',
  neutral: 'bg-white/8 text-mist',
}

function Outcome({ icon, tone, title, body }: { icon: ReactNode; tone: keyof typeof TONES; title: string; body: ReactNode }) {
  return (
    <div className="animate-pop-in flex flex-col items-center gap-3 pt-4 text-center" role="status">
      <span className={cn('flex h-20 w-20 items-center justify-center rounded-full', TONES[tone])}>{icon}</span>
      <h2 className="text-[24px] font-bold">{title}</h2>
      <p className="max-w-[34ch] text-[14px] text-mist">{body}</p>
    </div>
  )
}

/** The reference to quote, with a copy button (support finds the order by it) */
function ReferenceLine({ reference }: { reference: string }) {
  return (
    <div className="surface flex items-center gap-3 rounded-2xl p-3">
      <div className="min-w-0 flex-1">
        <p className="text-[12px] font-semibold text-mist">Payment reference</p>
        <p className="select-all break-all font-mono text-[13px]">{reference}</p>
      </div>
      <button
        type="button"
        aria-label="Copy the payment reference"
        onClick={() => {
          sound.play('click')
          void copy(reference).then((ok) => (ok ? toast.success('Reference copied') : toast.error('Could not copy. Press and hold the reference to copy it.')))
        }}
        className="tap flex shrink-0 items-center justify-center rounded-full bg-white/8 text-mist hover:text-cloud"
      >
        <Copy size={18} />
      </button>
    </div>
  )
}
