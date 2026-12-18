import { Check, ChevronDown, Minus, Plus } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { cn } from './cn'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'

/* ----------------------------------------------------------------------------
 * Field wrapper: label + control + inline message
 * -------------------------------------------------------------------------- */
interface FieldProps {
  label: string
  htmlFor?: string
  hint?: ReactNode
  error?: string | null
  /** Positive inline status (e.g. "Available") */
  success?: ReactNode
  children: ReactNode
  className?: string
}

export function Field({ label, htmlFor, hint, error, success, children, className }: FieldProps) {
  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <label htmlFor={htmlFor} className="text-[13px] font-semibold text-mist">
        {label}
      </label>
      {children}
      {/* The message fades in under its field (CSS, so the sign-in screens need no animation library) */}
      {error ? (
        <p key="error" role="alert" className="field-msg-in text-[13px] font-medium text-coral">
          {error}
        </p>
      ) : success ? (
        <p key="success" className="field-msg-in flex items-center gap-1 text-[13px] font-medium text-mint">
          {success}
        </p>
      ) : hint ? (
        <p key="hint" className="text-[13px] text-mist">
          {hint}
        </p>
      ) : null}
    </div>
  )
}

/* ----------------------------------------------------------------------------
 * Inputs
 * -------------------------------------------------------------------------- */
const controlBase =
  'w-full rounded-field surface-2 px-4 text-[15px] text-cloud outline-none transition-[box-shadow,border-color] duration-150 placeholder:text-haze focus:border-grape-2 focus:shadow-[0_0_0_4px_rgba(138,92,255,0.25)] disabled:opacity-60'

interface InputProps extends ComponentProps<'input'> {
  invalid?: boolean
  leading?: ReactNode
  suffix?: ReactNode
}

export function Input({ invalid, leading, suffix, className, ...rest }: InputProps) {
  return (
    <div className="relative flex items-center">
      {leading && <span className="pointer-events-none absolute left-4 text-[15px] font-semibold text-mist">{leading}</span>}
      <input
        className={cn(controlBase, 'h-12', leading ? 'pl-16' : null, suffix ? 'pr-12' : null, invalid && 'border-coral/70', className)}
        {...rest}
      />
      {suffix && <span className="absolute right-3 flex items-center">{suffix}</span>}
    </div>
  )
}

export function Textarea({ invalid, className, ...rest }: ComponentProps<'textarea'> & { invalid?: boolean }) {
  return <textarea className={cn(controlBase, 'min-h-[88px] py-3', invalid && 'border-coral/70', className)} {...rest} />
}

interface SelectProps extends ComponentProps<'select'> {
  invalid?: boolean
  options: readonly string[] | readonly { value: string; label: string }[]
  placeholder?: string
}

export function Select({ invalid, options, placeholder, className, ...rest }: SelectProps) {
  return (
    <div className="relative">
      <select className={cn(controlBase, 'h-12 appearance-none pr-10', invalid && 'border-coral/70', className)} {...rest}>
        {placeholder && <option value="">{placeholder}</option>}
        {options.map((opt) =>
          typeof opt === 'string' ? (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ) : (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ),
        )}
      </select>
      <ChevronDown size={18} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-mist" />
    </div>
  )
}

/* ----------------------------------------------------------------------------
 * Toggle
 * -------------------------------------------------------------------------- */
interface ToggleProps {
  checked: boolean
  onChange: (next: boolean) => void
  label: ReactNode
  description?: ReactNode
  disabled?: boolean
}

export function Toggle({ checked, onChange, label, description, disabled }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => {
        sound.play('click')
        haptics.select()
        onChange(!checked)
      }}
      className="tap flex w-full items-center justify-between gap-4 py-2 text-left disabled:opacity-60"
    >
      <span className="min-w-0">
        <span className="block text-[15px] font-semibold text-cloud">{label}</span>
        {description && <span className="block text-[13px] text-haze">{description}</span>}
      </span>
      <span
        className={cn(
          'relative inline-flex h-7 w-12 shrink-0 items-center rounded-pill transition-colors duration-200',
          checked ? 'bg-mint' : 'bg-white/15',
        )}
      >
        <span
          className={cn(
            'absolute left-1 flex h-5 w-5 items-center justify-center rounded-full bg-white shadow',
            'transition-transform duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)]',
            checked && 'translate-x-[22px]',
          )}
        >
          {checked && <Check size={12} className="text-ink" strokeWidth={3} />}
        </span>
      </span>
    </button>
  )
}

/* ----------------------------------------------------------------------------
 * Stepper (quantity)
 * -------------------------------------------------------------------------- */
interface StepperProps {
  value: number
  min?: number
  max?: number
  onChange: (next: number) => void
  className?: string
}

export function Stepper({ value, min = 1, max = 99, onChange, className }: StepperProps) {
  const set = (next: number) => {
    const clamped = Math.max(min, Math.min(max, next))
    if (clamped !== value) {
      sound.play('click')
      haptics.select()
      onChange(clamped)
    }
  }
  const btn =
    'tap flex h-12 w-12 items-center justify-center rounded-full glass text-cloud disabled:opacity-35 active:scale-90 transition-transform'
  return (
    <div className={cn('flex items-center gap-3', className)}>
      <button type="button" aria-label="Fewer" className={btn} onClick={() => set(value - 1)} disabled={value <= min}>
        <Minus size={20} />
      </button>
      <div className="relative flex h-12 min-w-[72px] items-center justify-center overflow-hidden rounded-field surface-2">
        {/* A new key per value replays the pop on every change */}
        <span key={value} className="nums animate-pop-in text-2xl font-bold" aria-live="polite">
          {value}
        </span>
      </div>
      <button type="button" aria-label="More" className={btn} onClick={() => set(value + 1)} disabled={value >= max}>
        <Plus size={20} />
      </button>
    </div>
  )
}
