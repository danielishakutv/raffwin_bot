/**
 * The pieces every sign-in, sign-up, reset and claim screen is built from.
 * Part of the first paint (sign-in and sign-up import it), so no
 * framer-motion, no sheet, no sound engine: CSS motion only.
 */
import { AlertCircle, Eye, EyeOff, Info } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Field, Input } from '@/components/ui/Field'
import { LogoMark, Wordmark } from '@/components/ui/Logo'
import { cn } from '@/components/ui/cn'
import { passwordStrength } from './form'

/* Frame ----------------------------------------------------------------------- */

/**
 * One column, the logo (a way home) on top, one heading, then the form.
 * Centred 520px column like the rest of the player app.
 */
export function AuthFrame({ title, intro, children, footer }: { title: string; intro?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <main className="safe-top mx-auto flex min-h-dvh w-full max-w-[520px] flex-col px-5 pb-8">
      <div className="pt-5">
        <Link to="/" aria-label="Raffle Win home" className="tap inline-flex items-center gap-2 rounded-field">
          <LogoMark size={32} />
          <Wordmark className="text-xl" />
        </Link>
      </div>
      <div className="animate-rise-in flex flex-1 flex-col pt-8">
        <h1 className="text-[28px] font-bold leading-tight">{title}</h1>
        {intro && <div className="mt-2 text-[15px] leading-6 text-mist">{intro}</div>}
        <div className="mt-6 flex flex-col">{children}</div>
      </div>
      {footer && <div className="mt-8 flex flex-col items-center gap-3 text-center text-[14px] text-mist">{footer}</div>}
    </main>
  )
}

/* Messages -------------------------------------------------------------------- */

/**
 * A sentence for the whole form (the server's own words): a refused sign-in,
 * a rate limit, a channel that is down. Announced to screen readers when it
 * appears. `tone="info"` for news that is not a failure.
 */
export function FormNotice({ children, tone = 'error', className }: { children: ReactNode; tone?: 'error' | 'info'; className?: string }) {
  const Icon = tone === 'error' ? AlertCircle : Info
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'field-msg-in flex items-start gap-2.5 rounded-field border px-3.5 py-3 text-[14px] leading-5',
        tone === 'error' ? 'border-coral/40 bg-coral/10 text-cloud' : 'border-electric/40 bg-electric/10 text-cloud',
        className,
      )}
    >
      <Icon size={18} aria-hidden className={cn('mt-0.5 shrink-0', tone === 'error' ? 'text-coral' : 'text-electric-2')} />
      <div className="min-w-0">{children}</div>
    </div>
  )
}

/** For people who played inside Telegram before the move (spec 1.5.1) */
export function LegacyHint() {
  return (
    <p className="rounded-field border border-white/10 bg-white/5 px-3.5 py-3 text-[13px] leading-5 text-mist">
      Played on Telegram before? Create your account with the same phone number and your Raffs come with you.
    </p>
  )
}

/* Password -------------------------------------------------------------------- */

interface PasswordFieldProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  /** current-password to sign in, new-password to set one */
  autoComplete: 'current-password' | 'new-password'
  error?: string | null
  /** Show the rule and a strength hint while typing (new passwords only) */
  strength?: boolean
  /** The phone or email this account signs in with, so the hint can say "not your phone number" */
  identifier?: string
  onBlur?: () => void
  autoFocus?: boolean
}

/** A password field with show/hide and, for a new password, a plain strength hint. */
export function PasswordField({ id, label, value, onChange, autoComplete, error, strength, identifier, onBlur, autoFocus }: PasswordFieldProps) {
  const [shown, setShown] = useState(false)
  const hintId = useId()
  const meter = strength && value ? passwordStrength(value, identifier) : null
  return (
    <Field
      label={label}
      htmlFor={id}
      error={error}
      hint={
        strength ? (
          meter ? (
            <span id={hintId} className="flex flex-col gap-1.5" aria-live="polite">
              <StrengthBars level={meter.level} />
              <span className={meter.problem ? 'text-mist' : 'text-mint'}>{meter.text}</span>
            </span>
          ) : (
            <span id={hintId}>At least 8 characters. A short phrase you will remember works well.</span>
          )
        ) : undefined
      }
    >
      <Input
        id={id}
        name={autoComplete === 'new-password' ? 'new-password' : 'password'}
        type={shown ? 'text' : 'password'}
        autoComplete={autoComplete}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        invalid={!!error}
        aria-invalid={!!error || undefined}
        aria-describedby={strength ? hintId : undefined}
        autoFocus={autoFocus}
        suffix={
          <button
            type="button"
            onClick={() => setShown((s) => !s)}
            aria-label={shown ? 'Hide password' : 'Show password'}
            aria-pressed={shown}
            aria-controls={id}
            className="flex h-10 w-10 items-center justify-center rounded-full text-mist hover:text-cloud"
          >
            {shown ? <EyeOff size={20} aria-hidden /> : <Eye size={20} aria-hidden />}
          </button>
        }
      />
    </Field>
  )
}

function StrengthBars({ level }: { level: 0 | 1 | 2 | 3 }) {
  const tone = level >= 3 ? 'bg-mint' : level === 2 ? 'bg-sun' : 'bg-coral'
  return (
    <span className="flex gap-1.5" aria-hidden>
      {[1, 2, 3].map((n) => (
        <span key={n} className={cn('h-1.5 flex-1 rounded-pill transition-colors duration-200', n <= Math.max(level, 1) ? tone : 'bg-white/10')} />
      ))}
    </span>
  )
}

/* Phone or email ---------------------------------------------------------------- */

export type ContactKind = 'phone' | 'email'

interface ContactInputProps {
  id: string
  kind: ContactKind
  value: string
  onChange: (value: string) => void
  error?: string | null
  onBlur?: () => void
  label?: string
  hint?: ReactNode
  autoFocus?: boolean
}

/** A phone number or an email field with the right keyboard and autofill for each (spec 5.1). */
export function ContactInput({ id, kind, value, onChange, error, onBlur, label, hint, autoFocus }: ContactInputProps) {
  return (
    <Field label={label ?? (kind === 'phone' ? 'Phone number' : 'Email address')} htmlFor={id} error={error} hint={hint}>
      {kind === 'phone' ? (
        <Input
          id={id}
          name="tel"
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          placeholder="0803 123 4567"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          invalid={!!error}
          aria-invalid={!!error || undefined}
          autoFocus={autoFocus}
        />
      ) : (
        <Input
          id={id}
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="you@example.com"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          invalid={!!error}
          aria-invalid={!!error || undefined}
          autoFocus={autoFocus}
        />
      )}
    </Field>
  )
}

/**
 * "Phone number" or "Email": two real radio buttons (arrow keys and screen
 * readers work as they always do), styled as a segmented control. A channel
 * that is not working right now is shown but cannot be picked, with the reason.
 */
export function ContactKindPicker({
  value,
  onChange,
  unavailable,
  legend = 'Sign up with',
}: {
  value: ContactKind
  onChange: (kind: ContactKind) => void
  unavailable: { phone: boolean; email: boolean }
  legend?: string
}) {
  const name = useId()
  const options: { kind: ContactKind; label: string }[] = [
    { kind: 'phone', label: 'Phone number' },
    { kind: 'email', label: 'Email' },
  ]
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-[13px] font-semibold text-mist">{legend}</legend>
      <div className="grid grid-cols-2 gap-1 rounded-field surface-2 p-1">
        {options.map((o) => {
          const off = unavailable[o.kind]
          return (
            <label
              key={o.kind}
              className={cn(
                'relative flex h-10 cursor-pointer items-center justify-center rounded-[10px] text-[14px] font-bold transition-colors',
                'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-sun',
                value === o.kind ? 'bg-brand text-white shadow-glow' : 'text-mist hover:text-cloud',
                off && 'cursor-not-allowed opacity-45',
              )}
            >
              <input
                type="radio"
                name={name}
                value={o.kind}
                checked={value === o.kind}
                disabled={off}
                onChange={() => onChange(o.kind)}
                className="sr-only"
              />
              {o.label}
            </label>
          )
        })}
      </div>
      {/* Both off: the page's own notice already says no code can be sent, so no channel is suggested */}
      {(unavailable.phone || unavailable.email) && !(unavailable.phone && unavailable.email) && (
        <p className="text-[13px] text-mist">
          {unavailable.phone ? 'Phone codes are not available right now, so use your email.' : 'Email codes are not available right now, so use your phone number.'}
        </p>
      )}
    </fieldset>
  )
}
