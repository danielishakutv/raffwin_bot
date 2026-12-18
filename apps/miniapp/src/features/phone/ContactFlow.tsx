import { Check, EyeOff, Mail, Phone, Send, Trophy, Truck } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { validateEmail, validatePhone, type Challenge } from '@raffwin/shared'
import { startContactChange, verifyContactChange } from '@/api/account'
import { BouncyButton } from '@/components/ui/BouncyButton'
import type { Profile } from '@/data/types'
import { CodeStep } from '@/features/auth/CodeStep'
import { useBusy, usePublicConfig } from '@/features/auth/form'
import { NO_PROBLEM, readProblem, type Problem } from '@/features/auth/problems'
import { ContactInput, FormNotice, PasswordField, type ContactKind } from '@/features/auth/ui'
import { formatPhoneDisplay } from '@/services/format'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'

const PHONE_REASONS = [
  { icon: Trophy, tone: 'bg-sun/15 text-sun', text: 'If you win, we call you to arrange your prize.' },
  { icon: Truck, tone: 'bg-mint/15 text-mint', text: 'The courier calls this number when your prize reaches the motor park.' },
  { icon: EyeOff, tone: 'bg-grape/30 text-grape-2', text: 'Never shown to other players. Used only to reach you about your account and prizes.' },
]

export interface ContactFlowProps {
  /** What to add or change; 'phone' unless the caller says otherwise */
  kind?: ContactKind
  /**
   * When phone codes are not available right now (signup.phone false), a
   * verified email satisfies the phone checks (spec 8.1.14), so the flow
   * offers the email instead. Off for a screen that must have this exact kind.
   */
  allowSwitch?: boolean
  /** Why it is needed right now, in one sentence (shown above the form) */
  reason?: ReactNode
  /** Called once the contact is verified and on the account, with the updated profile */
  onSaved?: (profile: Profile) => void
  /** The button shown after saving (e.g. "Start playing", "Continue with my entry") */
  savedLabel: string
  onSavedClick: () => void
  /** Show the three "why we ask" lines for a phone number (default true) */
  showReasons?: boolean
  /** The send button's words (default "Send me a code") */
  sendLabel?: string
  /** The code step's button (default "Verify my number" / "Verify my email") */
  verifyLabel?: string
  /**
   * Show the "saved" screen with savedLabel after the code (default true).
   * False for a caller that carries straight on (the top-up pays at once).
   */
  showSaved?: boolean
  /** Rewords a refusal from sending the code for this screen (the top-up says email codes are down, not "use your phone") */
  mapProblem?: (p: Problem) => Problem
}

type Step = { name: 'enter' } | { name: 'code'; challenge: Challenge; value: string } | { name: 'saved'; value: string; kind: ContactKind }

/**
 * Add or change the phone number or the email on the signed-in account
 * (docs/WEB-APP-SPEC.md 1.4 and 8.1.9): the new number or address and the
 * current password, then the 6-digit code sent to it. One component for
 * onboarding, entering a raffle, sending Raffs, KYC and the security page;
 * the sheets in PhoneShare.tsx wrap it.
 */
export function ContactFlow({
  kind: wanted = 'phone',
  allowSwitch = true,
  reason,
  onSaved,
  savedLabel,
  onSavedClick,
  showReasons = true,
  sendLabel = 'Send me a code',
  verifyLabel,
  showSaved = true,
  mapProblem,
}: ContactFlowProps) {
  const profile = useAppStore((s) => s.profile)
  const setProfile = useAppStore((s) => s.setProfile)
  const config = usePublicConfig()
  const [chosen, setChosen] = useState<ContactKind | null>(null)
  const [step, setStep] = useState<Step>({ name: 'enter' })
  const [value, setValue] = useState('')
  const [password, setPassword] = useState('')
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [problem, setProblem] = useState<Problem>(NO_PROBLEM)
  const [downHere, setDownHere] = useState<ContactKind | null>(null)
  const { busy, run } = useBusy()
  // The latest callback, so a verify that finishes after a re-render calls the current one
  const savedRef = useRef(onSaved)
  useEffect(() => {
    savedRef.current = onSaved
  }, [onSaved])

  // Phone codes off (config, or the server said so just now): an email does the job, when switching is allowed
  const phoneDown = downHere === 'phone' || config?.signup.phone === false
  const kind: ContactKind = chosen ?? (wanted === 'phone' && allowSwitch && phoneDown && !profile?.emailVerified ? 'email' : wanted)
  const current = kind === 'phone' ? (profile?.phoneVerified && profile.phone ? formatPhoneDisplay(profile.phone) : null) : profile?.emailVerified ? profile.email : null

  const local = {
    identifier: kind === 'phone' ? validatePhone(value) : validateEmail(value),
    password: password.trim() ? null : 'Enter your password',
  }
  const fieldError = (name: 'identifier' | 'password') => problem.fields[name] ?? (touched[name] ? local[name] : null)

  const switchTo = (next: ContactKind) => {
    setChosen(next)
    setValue('')
    setTouched({})
    setProblem(NO_PROBLEM)
  }

  const send = () =>
    run(async () => {
      setTouched({ identifier: true, password: true })
      if (local.identifier || local.password) return
      setProblem(NO_PROBLEM)
      try {
        const challenge = await startContactChange({ identifier: value.trim(), password })
        setStep({ name: 'code', challenge, value: value.trim() })
      } catch (e) {
        const p = readProblem(e, ['identifier', 'password'])
        // A refused password comes back as a sign-in refusal: it belongs under the password field
        if (p.code === 'LOGIN_FAILED' && p.message) {
          setProblem({ ...p, fields: { ...p.fields, password: p.message }, message: null })
          setPassword('')
          return
        }
        if (p.code === 'NOT_READY') setDownHere(kind)
        setProblem(mapProblem ? mapProblem(p) : p)
      }
    })

  if (step.name === 'saved' && !showSaved) {
    // The caller carries on by itself (onSaved); this stays only until it does
    return (
      <p className="flex items-center justify-center gap-2 py-2 text-[14px] font-semibold text-mint" role="status">
        <Check size={16} strokeWidth={3} aria-hidden />
        {step.kind === 'phone' ? 'Phone number saved' : 'Email confirmed'}
      </p>
    )
  }

  if (step.name === 'saved') {
    return (
      <div className="flex flex-col gap-5">
        <div className="animate-pop-in flex flex-col items-center gap-3 py-4 text-center" role="status">
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-lagoon text-ink shadow-glow-mint">
            <Check size={34} strokeWidth={3} aria-hidden />
          </span>
          <p className="text-[18px] font-bold">{step.kind === 'phone' ? 'Phone number saved' : 'Email saved'}</p>
          <p className="nums text-[15px] font-semibold text-mist">{step.value}</p>
          {step.kind === 'phone' && <p className="max-w-[32ch] text-[13px] text-mist">If you win, this is the number we call.</p>}
        </div>
        <BouncyButton size="lg" block pulse onClick={onSavedClick}>
          {savedLabel}
        </BouncyButton>
      </div>
    )
  }

  if (step.name === 'code') {
    return (
      <CodeStep
        challenge={step.challenge}
        onChallenge={(challenge) => setStep({ ...step, challenge })}
        submitLabel={verifyLabel ?? (kind === 'phone' ? 'Verify my number' : 'Verify my email')}
        onChangeDestination={() => setStep({ name: 'enter' })}
        onSubmit={async (code) => {
          const updated = await verifyContactChange({ challengeId: step.challenge.challengeId, code })
          setProfile(updated)
          const shown = kind === 'phone' && updated.phone ? formatPhoneDisplay(updated.phone) : kind === 'email' && updated.email ? updated.email : step.value
          setStep({ name: 'saved', value: shown, kind })
          setPassword('')
          sound.play('chime')
          haptics.notify('success')
          savedRef.current?.(updated)
        }}
      />
    )
  }

  const other: ContactKind = kind === 'phone' ? 'email' : 'phone'
  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        void send()
      }}
    >
      {reason && <p className="text-[14px] leading-6 text-mist">{reason}</p>}
      {kind === 'phone' && showReasons && (
        <ul className="flex flex-col gap-2.5">
          {PHONE_REASONS.map((r) => (
            <li key={r.text} className="flex items-start gap-3">
              <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${r.tone}`}>
                <r.icon size={18} aria-hidden />
              </span>
              <span className="pt-1.5 text-[14px] leading-5 text-cloud">{r.text}</span>
            </li>
          ))}
        </ul>
      )}
      {kind === 'email' && wanted === 'phone' && phoneDown && (
        <FormNotice tone="info">Codes by text message are not available right now. Verify your email instead; it does the same job for now.</FormNotice>
      )}

      <ContactInput
        id={`contact-${kind}`}
        kind={kind}
        label={current ? (kind === 'phone' ? 'New phone number' : 'New email address') : undefined}
        hint={current ? `Now: ${current}` : kind === 'phone' ? 'A Nigerian number. We text it a code.' : 'We email it a code.'}
        value={value}
        onChange={setValue}
        onBlur={() => setTouched((t) => ({ ...t, identifier: true }))}
        error={fieldError('identifier')}
      />
      <PasswordField
        id={`contact-password-${kind}`}
        label="Your Raffle Win password"
        autoComplete="current-password"
        value={password}
        onChange={setPassword}
        onBlur={() => setTouched((t) => ({ ...t, password: true }))}
        error={fieldError('password')}
      />

      {problem.message && (
        <FormNotice>
          {problem.message}
          {problem.code === 'NOT_READY' && allowSwitch && (
            <button type="button" onClick={() => switchTo(other)} className="tap mt-1 block font-semibold text-cloud underline underline-offset-4">
              {other === 'email' ? 'Use my email instead' : 'Use my phone number instead'}
            </button>
          )}
        </FormNotice>
      )}

      <BouncyButton type="submit" size="lg" block loading={busy} icon={kind === 'phone' ? <Phone size={18} aria-hidden /> : <Mail size={18} aria-hidden />}>
        {sendLabel}
      </BouncyButton>
      <p className="flex items-center justify-center gap-1.5 text-center text-[12px] text-mist">
        <Send size={12} aria-hidden />
        {kind === 'phone' ? 'A text message with a 6-digit code. It works for 10 minutes.' : 'An email with a 6-digit code. It works for 10 minutes.'}
      </p>
    </form>
  )
}
