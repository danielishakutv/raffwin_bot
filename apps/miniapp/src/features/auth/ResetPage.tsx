import { Send } from 'lucide-react'
import { useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { parseIdentifier, validateIdentifier, validatePassword, type Challenge } from '@raffwin/shared'
import { startReset, verifyReset } from '@/api/auth'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Field, Input } from '@/components/ui/Field'
import { toast } from '@/components/ui/toastStore'
import { CodeStep } from './CodeStep'
import { useBusy, useFinishSignIn } from './form'
import { NO_PROBLEM, readProblem, type Problem } from './problems'
import { AuthFrame, FormNotice, PasswordField } from './ui'

/**
 * /reset (docs/WEB-APP-SPEC.md 1.4): the phone or email, then the code and a
 * new password on one screen. The start answers the same way whether or not
 * an account uses that phone or email, so the copy never says "we found your
 * account". Setting the password signs out every other device and signs in
 * here.
 */
export function ResetPage() {
  const location = useLocation()
  const handed = (location.state as { identifier?: string } | null)?.identifier ?? ''
  const [identifier, setIdentifier] = useState(handed)
  const [challenge, setChallenge] = useState<Challenge | null>(null)
  const [problem, setProblem] = useState<Problem>(NO_PROBLEM)
  const [touched, setTouched] = useState(false)
  const { busy, run } = useBusy()

  const local = validateIdentifier(identifier)
  const identifierError = problem.fields.identifier ?? (touched ? local : null)

  const send = () =>
    run(async () => {
      setTouched(true)
      if (local) return
      setProblem(NO_PROBLEM)
      try {
        setChallenge(await startReset({ identifier: identifier.trim() }))
      } catch (e) {
        setProblem(readProblem(e, ['identifier']))
      }
    })

  if (challenge) {
    return <ResetCode challenge={challenge} identifier={identifier.trim()} onChallenge={setChallenge} onBack={() => setChallenge(null)} />
  }

  const kind = parseIdentifier(identifier)?.kind
  return (
    <AuthFrame
      title="Reset your password"
      intro="Enter the phone number or email you sign in with. If it is on a Raffle Win account, we send it a code."
      footer={
        <Link to="/signin" className="font-semibold text-cloud underline underline-offset-4">
          Back to sign in
        </Link>
      }
    >
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          void send()
        }}
      >
        <Field label="Phone number or email" htmlFor="reset-identifier" error={identifierError}>
          <Input
            id="reset-identifier"
            name="username"
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="0803 123 4567 or you@example.com"
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            onBlur={() => setTouched(true)}
            invalid={!!identifierError}
            aria-invalid={!!identifierError || undefined}
            autoFocus
          />
        </Field>
        {problem.message && (
          <FormNotice>
            {problem.message}
            {problem.code === 'NOT_READY' && (
              <span className="mt-1 block text-mist">
                {kind === 'phone' ? 'If your account also has an email, enter that instead.' : 'If your account also has a phone number, enter that instead.'}
              </span>
            )}
          </FormNotice>
        )}
        <BouncyButton type="submit" size="lg" block loading={busy} icon={<Send size={18} aria-hidden />}>
          Send me a code
        </BouncyButton>
      </form>
    </AuthFrame>
  )
}

/** The code and the new password, checked together by /auth/reset/verify */
function ResetCode({
  challenge,
  identifier,
  onChallenge,
  onBack,
}: {
  challenge: Challenge
  identifier: string
  onChallenge: (c: Challenge) => void
  onBack: () => void
}) {
  const finish = useFinishSignIn()
  const [password, setPassword] = useState('')
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const passwordRef = useRef<HTMLDivElement>(null)

  return (
    <AuthFrame title="Choose a new password" intro="If that phone number or email is on a Raffle Win account, a code is on its way.">
      <CodeStep
        challenge={challenge}
        onChallenge={onChallenge}
        submitLabel="Save new password"
        onChangeDestination={onBack}
        changeLabel="Use a different phone number or email"
        onCodeComplete={() => passwordRef.current?.querySelector('input')?.focus()}
        onSubmit={async (code) => {
          const local = validatePassword(password, identifier)
          if (local) {
            setPasswordError(local)
            passwordRef.current?.querySelector('input')?.focus()
            return
          }
          setPasswordError(null)
          try {
            await verifyReset({ challengeId: challenge.challengeId, code, password })
          } catch (e) {
            const p = readProblem(e, ['password'])
            if (p.fields.password) {
              setPasswordError(p.fields.password)
              return
            }
            throw e
          }
          toast.success('Your password is changed. Any other device was signed out.')
          await finish('/')
        }}
      >
        <div ref={passwordRef}>
          <PasswordField
            id="reset-password"
            label="New password"
            autoComplete="new-password"
            value={password}
            onChange={(v) => {
              setPassword(v)
              if (passwordError) setPasswordError(null)
            }}
            error={passwordError}
            strength
            identifier={identifier}
          />
        </div>
      </CodeStep>
    </AuthFrame>
  )
}
