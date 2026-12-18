import { Gift, UserPlus } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { validateEmail, validateFullName, validatePassword, validatePhone } from '@raffwin/shared'
import { startSignup } from '@/api/auth'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Field, Input } from '@/components/ui/Field'
import { readReferralCode } from '@/services/referral'
import { useBusy, usePublicConfig } from './form'
import { NO_PROBLEM, readProblem, type Problem } from './problems'
import { signupDraft, type VerifyState } from './signupDraft'
import { AuthFrame, ContactInput, ContactKindPicker, FormNotice, LegacyHint, PasswordField, type ContactKind } from './ui'

const FIELDS = ['fullName', 'identifier', 'password'] as const

/**
 * /signup (docs/WEB-APP-SPEC.md 1.4 and 5.1): full name, a phone number or an
 * email, a password; then the code screen (/verify). A referral code kept
 * from /r/<code> goes along as `ref` and shows as "Invited by a friend".
 * Part of the first paint.
 */
export function SignUpPage() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const config = usePublicConfig()
  const [ref] = useState(() => readReferralCode())
  // Coming back from the code screen ("use a different number") finds the form as it was left
  const [fullName, setFullName] = useState(signupDraft.fullName)
  const [kind, setKind] = useState<ContactKind>(signupDraft.kind)
  const [identifier, setIdentifier] = useState(signupDraft.identifier)
  const [password, setPassword] = useState(signupDraft.password)
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [problem, setProblem] = useState<Problem>(NO_PROBLEM)
  // A channel the server said is down during this visit, even if the config (cached up to 30 s) still offers it
  const [down, setDown] = useState<{ phone: boolean; email: boolean }>({ phone: false, email: false })
  const { busy, run } = useBusy()

  const unavailable = {
    phone: down.phone || config?.signup.phone === false,
    email: down.email || config?.signup.email === false,
  }
  const nothingWorks = unavailable.phone && unavailable.email
  // The config arrived saying the chosen channel is off: move to the one that works
  const shownKind: ContactKind = unavailable[kind] && !unavailable[kind === 'phone' ? 'email' : 'phone'] ? (kind === 'phone' ? 'email' : 'phone') : kind

  const local = {
    fullName: validateFullName(fullName),
    identifier: shownKind === 'phone' ? validatePhone(identifier) : validateEmail(identifier),
    password: validatePassword(password, identifier),
  }
  /** Our own check shows once the field was left (or on submit); the server's answer always shows */
  const fieldError = (name: (typeof FIELDS)[number]) => problem.fields[name] ?? (touched[name] ? local[name] : null)

  const chooseKind = (next: ContactKind) => {
    if (next === shownKind) return
    setKind(next)
    setIdentifier('')
    setTouched((t) => ({ ...t, identifier: false }))
    setProblem(NO_PROBLEM)
  }

  const submit = () =>
    run(async () => {
      setTouched({ fullName: true, identifier: true, password: true })
      if (local.fullName || local.identifier || local.password) {
        setProblem(NO_PROBLEM)
        return
      }
      setProblem(NO_PROBLEM)
      Object.assign(signupDraft, { fullName, kind: shownKind, identifier, password })
      try {
        const challenge = await startSignup({ identifier: identifier.trim(), password, fullName: fullName.trim(), ...(ref ? { ref } : {}) })
        const state: VerifyState = { challenge, next: params.get('next') }
        navigate('/verify', { state })
      } catch (e) {
        const p = readProblem(e, FIELDS)
        if (p.code === 'NOT_READY') {
          // That channel is not working (spec 1.3): say so in the server's words and offer the other one
          setDown((d) => ({ ...d, [shownKind]: true }))
          setKind(shownKind === 'phone' ? 'email' : 'phone')
          setIdentifier('')
          setTouched((t) => ({ ...t, identifier: false }))
        }
        setProblem(p)
      }
    })

  return (
    <AuthFrame
      title="Create your account"
      intro="It takes a minute. We send you a code to check it is really you."
      footer={
        <p>
          Already have an account?{' '}
          <Link
            to={params.get('next') ? `/signin?next=${encodeURIComponent(params.get('next') ?? '')}` : '/signin'}
            className="font-semibold text-cloud underline underline-offset-4"
          >
            Sign in
          </Link>
        </p>
      }
    >
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {ref && (
          <p className="flex items-center gap-2 self-start rounded-pill bg-mint/15 px-3 py-1.5 text-[13px] font-bold text-mint">
            <Gift size={16} aria-hidden />
            Invited by a friend
          </p>
        )}

        {nothingWorks && (
          <FormNotice>Sign-up is not available right now because no code can be sent. Please try again later.</FormNotice>
        )}

        <Field label="Full name" htmlFor="signup-name" error={fieldError('fullName')} hint="As on your ID. We need it to hand over prizes.">
          <Input
            id="signup-name"
            name="name"
            type="text"
            autoComplete="name"
            autoCapitalize="words"
            placeholder="Ada Obi"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            onBlur={() => setTouched((t) => ({ ...t, fullName: true }))}
            invalid={!!fieldError('fullName')}
            aria-invalid={!!fieldError('fullName') || undefined}
            autoFocus={!fullName}
          />
        </Field>

        <ContactKindPicker value={shownKind} onChange={chooseKind} unavailable={unavailable} />

        <ContactInput
          id="signup-identifier"
          kind={shownKind}
          value={identifier}
          onChange={setIdentifier}
          onBlur={() => setTouched((t) => ({ ...t, identifier: true }))}
          error={fieldError('identifier')}
          hint={shownKind === 'phone' ? 'A Nigerian number. You sign in with it.' : 'You sign in with it.'}
        />

        <PasswordField
          id="signup-password"
          label="Password"
          autoComplete="new-password"
          value={password}
          onChange={setPassword}
          onBlur={() => setTouched((t) => ({ ...t, password: true }))}
          error={fieldError('password')}
          strength
          identifier={identifier}
        />

        {problem.message && <FormNotice>{problem.message}</FormNotice>}

        <BouncyButton type="submit" size="lg" block loading={busy} disabled={nothingWorks} icon={<UserPlus size={18} aria-hidden />}>
          Create account
        </BouncyButton>

        <p className="text-center text-[12px] leading-5 text-mist">You must be 18 or older. You agree to the rules before your first raffle.</p>

        <LegacyHint />
      </form>
    </AuthFrame>
  )
}
