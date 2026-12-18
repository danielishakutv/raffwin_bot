/**
 * The 6-digit code box used by every second step (sign-in, authenticator
 * set-up, own email): digits only, a pasted "123 456" becomes 123456, and six
 * digits submit by themselves, once per value.
 */
import { forwardRef, useImperativeHandle, useRef } from 'react'
import { TextInput } from './ui'

export interface CodeInputHandle {
  focus: () => void
  /** A new code is coming: the same six digits may be tried again */
  reset: () => void
}

export const CodeInput = forwardRef<
  CodeInputHandle,
  { value: string; onChange: (digits: string) => void; onComplete: (digits: string) => void; disabled?: boolean; busy?: boolean; autoFocus?: boolean; id?: string; label: string }
>(function CodeInput({ value, onChange, onComplete, disabled, busy, autoFocus, id, label }, ref) {
  const input = useRef<HTMLInputElement>(null)
  const tried = useRef<string | null>(null)
  useImperativeHandle(ref, () => ({
    focus: () => input.current?.focus(),
    reset: () => {
      tried.current = null
    },
  }))
  return (
    <TextInput
      ref={input}
      id={id}
      aria-label={label}
      autoFocus={autoFocus}
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9]*"
      maxLength={12}
      placeholder="123456"
      className="h-12 text-center font-mono text-[22px] font-bold tracking-[0.4em]"
      value={value}
      disabled={disabled}
      onChange={(e) => {
        const digits = e.target.value.replace(/\D/g, '').slice(0, 6)
        onChange(digits)
        if (digits.length === 6 && digits !== tried.current && !busy) {
          tried.current = digits
          onComplete(digits)
        }
      }}
    />
  )
})
