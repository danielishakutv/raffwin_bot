/**
 * The code screen (docs/WEB-APP-SPEC.md 1.3 and 5.1): six boxes, paste or type,
 * submits by itself once six digits are in, a resend countdown, wrong-code
 * and expired states, and (test builds only, when the server sends it) the
 * code itself in a clearly marked banner.
 *
 * Used by sign-up (/verify), password reset, account claims, the first
 * password of a Telegram account and the add-a-phone-or-email sheet.
 */
import { CODE_LENGTH, CODE_MAX_SENDS, type Challenge } from '@raffwin/shared'
import { FlaskConical, RefreshCw } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react'
import { resendCode } from '@/api/auth'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { cn } from '@/components/ui/cn'
import { toast } from '@/components/ui/toastStore'
import { useNow } from '@/hooks/useNow'
import { useBusy } from './form'
import { readProblem } from './problems'
import { FormNotice } from './ui'

/* The six boxes ----------------------------------------------------------------- */

interface CodeBoxesProps {
  id: string
  value: string
  onChange: (digits: string) => void
  invalid?: boolean
  disabled?: boolean
  /** Being checked: the digits cannot change, but the field keeps its focus (a disabled field would lose it) */
  readOnly?: boolean
  describedBy?: string
  autoFocus?: boolean
  inputRef?: Ref<HTMLInputElement>
}

/**
 * One real input (so paste, autofill from an SMS, the keyboard and screen
 * readers all work as on any field) laid over six boxes that show the digits.
 * The input's own text is transparent; the boxes are what the eye reads.
 */
export function CodeBoxes({ id, value, onChange, invalid, disabled, readOnly, describedBy, autoFocus, inputRef }: CodeBoxesProps) {
  const [focused, setFocused] = useState(false)
  const active = Math.min(value.length, CODE_LENGTH - 1)
  return (
    <div className="relative mx-auto w-full max-w-[360px]">
      <div className="grid grid-cols-6 gap-2" aria-hidden>
        {Array.from({ length: CODE_LENGTH }, (_, i) => (
          <span
            key={i}
            className={cn(
              'nums flex h-14 items-center justify-center rounded-field surface-2 font-display text-[26px] font-bold text-cloud transition-[box-shadow,border-color] duration-150',
              focused && i === active && !disabled && 'border-grape-2 shadow-[0_0_0_4px_rgba(138,92,255,0.25)]',
              invalid && 'border-coral/70',
            )}
          >
            {value[i] ?? (focused && i === active && !disabled ? <span className="h-7 w-0.5 animate-blink bg-cloud/80" /> : '')}
          </span>
        ))}
      </div>
      <input
        id={id}
        ref={inputRef}
        name="one-time-code"
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        maxLength={CODE_LENGTH + 8}
        value={value}
        disabled={disabled}
        readOnly={readOnly}
        aria-busy={readOnly || undefined}
        autoFocus={autoFocus}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        // Pasted "123 456" or "Your code is 123456" both become 123456
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, CODE_LENGTH))}
        className="absolute inset-0 h-full w-full cursor-text rounded-field bg-transparent text-[16px] text-transparent caret-transparent outline-none selection:bg-transparent disabled:cursor-not-allowed"
      />
    </div>
  )
}

/* The whole step -------------------------------------------------------------------- */

interface CodeStepProps {
  challenge: Challenge
  /** A new code was sent: the parent keeps the new Challenge (it may carry a new expiry or id) */
  onChallenge: (challenge: Challenge) => void
  /**
   * Checks the code (and whatever else the step collects). Throw the ApiError
   * to have it shown here; a parent that shows some refusals itself (a
   * password field) handles those and rethrows the rest.
   */
  onSubmit: (code: string) => Promise<void>
  submitLabel?: string
  /** Extra fields between the code and the button (reset: the new password). Turns off submitting by itself. */
  children?: ReactNode
  /** "Use a different number": back to where the destination was typed */
  onChangeDestination?: () => void
  changeLabel?: string
  /** Code boxes take focus at once (default true) */
  autoFocus?: boolean
  /** Six digits are in and the step has more fields (children): move the focus on to them */
  onCodeComplete?: () => void
}

export function CodeStep({
  challenge,
  onChallenge,
  onSubmit,
  submitLabel = 'Continue',
  children,
  onChangeDestination,
  changeLabel,
  autoFocus = true,
  onCodeComplete,
}: CodeStepProps) {
  const id = useId()
  const messageId = useId()
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [sends, setSends] = useState(1)
  const [resendNote, setResendNote] = useState<string | null>(null)
  const submit = useBusy()
  const resend = useBusy()
  const boxes = useRef<HTMLInputElement>(null)
  const now = useNow(1000)
  const expired = now >= challenge.expiresAt
  const waitMs = Math.max(0, challenge.resendAt - now)
  const autoSubmit = !children
  const lastTried = useRef<string | null>(null)

  const check = (digits: string) =>
    submit.run(async () => {
      setError(null)
      lastTried.current = digits
      try {
        await onSubmit(digits)
      } catch (e) {
        const problem = readProblem(e, ['code'])
        setError(problem.fields.code ?? problem.message)
        if (problem.code === 'CODE_INVALID' || problem.fields.code) {
          // A wrong code is cleared so the next one can be typed straight away
          setCode('')
          boxes.current?.focus()
        }
      }
    })

  // Six digits in: check them at once (not again for the same six after a refusal)
  useEffect(() => {
    if (autoSubmit && code.length === CODE_LENGTH && code !== lastTried.current && !expired) void check(code)
    // check is rebuilt every render; the code is what matters here
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, autoSubmit, expired])

  /** Digits typed, pasted or filled in from the test banner */
  const enter = (digits: string) => {
    setCode(digits)
    if (error) setError(null)
    if (!autoSubmit && digits.length === CODE_LENGTH && code.length < CODE_LENGTH) onCodeComplete?.()
  }

  const sendAgain = () =>
    resend.run(async () => {
      setResendNote(null)
      try {
        const next = await resendCode({ challengeId: challenge.challengeId })
        setSends((n) => n + 1)
        setCode('')
        setError(null)
        lastTried.current = null
        onChallenge(next)
        toast.success(next.channel === 'sms' ? 'A new code is on its way by text message.' : 'A new code is on its way by email.')
        boxes.current?.focus()
      } catch (e) {
        setResendNote(readProblem(e).message)
      }
    })

  const where =
    challenge.channel === 'sms' ? (
      <>
        We sent a 6-digit code by text message to <span className="nums font-semibold text-cloud">{challenge.sentTo}</span>.
      </>
    ) : (
      <>
        We emailed a 6-digit code to <span className="font-semibold text-cloud">{challenge.sentTo}</span>. If it is not there in a minute, look in
        your spam folder.
      </>
    )

  const outOfSends = sends >= CODE_MAX_SENDS

  return (
    <form
      noValidate
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        if (code.length < CODE_LENGTH) {
          setError('Enter all 6 digits of the code.')
          boxes.current?.focus()
          return
        }
        void check(code)
      }}
    >
      <p className="text-[15px] leading-6 text-mist">{where}</p>

      {challenge.devCode && (
        <div role="note" className="flex items-start gap-3 rounded-field border border-dashed border-sun/60 bg-sun/10 px-3.5 py-3">
          <FlaskConical size={18} aria-hidden className="mt-0.5 shrink-0 text-sun" />
          <div className="flex min-w-0 flex-1 flex-col gap-2 text-[13px] leading-5 text-cloud">
            <p>
              <span className="mr-1.5 rounded-pill bg-sun px-2 py-0.5 text-[11px] font-extrabold uppercase tracking-wide text-ink">Test build</span>
              No text or email service is set up here, so the code is shown instead:{' '}
              <span className="nums font-display text-[16px] font-bold tracking-[0.2em] text-sun">{challenge.devCode}</span>
            </p>
            <p className="text-mist">
              A phone or email that already has an account (or, for a reset, has none) gets a code that never works, exactly as on the live
              site.
            </p>
            <button
              type="button"
              onClick={() => enter(challenge.devCode ?? '')}
              className="tap self-start text-[13px] font-semibold text-sun underline underline-offset-4"
            >
              Fill it in
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-col gap-2">
        <label htmlFor={id} className="text-[13px] font-semibold text-mist">
          6-digit code
        </label>
        <CodeBoxes
          id={id}
          inputRef={boxes}
          value={code}
          onChange={enter}
          invalid={!!error}
          readOnly={submit.busy}
          describedBy={messageId}
          autoFocus={autoFocus}
        />
        <div id={messageId} className="min-h-5">
          {error ? (
            <p role="alert" className="field-msg-in text-[13px] font-medium text-coral">
              {error}
            </p>
          ) : expired ? (
            <p role="status" className="text-[13px] font-medium text-sun">
              This code has expired. Ask for a new one below.
            </p>
          ) : submit.busy && autoSubmit ? (
            <p role="status" className="text-[13px] text-mist">
              Checking the code...
            </p>
          ) : null}
        </div>
      </div>

      {children}

      <BouncyButton type="submit" size="lg" block loading={submit.busy} disabled={expired && !children}>
        {submitLabel}
      </BouncyButton>

      <div className="flex flex-col items-center gap-2 text-center text-[14px]">
        {outOfSends ? (
          <p className="text-mist">That was the last new code for this request. If it does not arrive, start again.</p>
        ) : waitMs > 0 && !expired ? (
          <p className="nums text-mist" aria-live="off">
            You can ask for a new code in {formatWait(waitMs)}
          </p>
        ) : (
          <BouncyButton variant="ghost" size="sm" sfx="click" loading={resend.busy} icon={<RefreshCw size={16} aria-hidden />} onClick={() => void sendAgain()}>
            Send a new code
          </BouncyButton>
        )}
        {resendNote && <FormNotice className="w-full text-left">{resendNote}</FormNotice>}
        {onChangeDestination && (
          <button type="button" onClick={onChangeDestination} className="tap px-2 font-semibold text-mist underline underline-offset-4 hover:text-cloud">
            {changeLabel ?? (challenge.channel === 'sms' ? 'Use a different number' : 'Use a different email')}
          </button>
        )}
      </div>
    </form>
  )
}

function formatWait(ms: number): string {
  const s = Math.ceil(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
