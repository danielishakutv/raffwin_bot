import { LogIn } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { signIn } from '@/api/auth'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Field, Input } from '@/components/ui/Field'
import { useAppStore } from '@/store/useAppStore'
import { useBusy, useFinishSignIn } from './form'
import { NO_PROBLEM, readProblem, type Problem } from './problems'
import { AuthFrame, FormNotice, LegacyHint, PasswordField } from './ui'

/** What another screen may hand over: the phone or email already typed there */
interface SignInState {
  identifier?: string
}

/**
 * /signin: phone or email plus password (docs/WEB-APP-SPEC.md 1.4 and 5.1).
 * A refusal is always the server's one sentence ("Those details are not
 * right.", with the minutes when the identifier is locked), shown above the
 * button; field problems go under their field. Part of the first paint.
 */
export function SignInPage() {
  const location = useLocation()
  const [params] = useSearchParams()
  const handed = (location.state as SignInState | null)?.identifier ?? ''
  const [identifier, setIdentifier] = useState(handed)
  const [password, setPassword] = useState('')
  const [problem, setProblem] = useState<Problem>(NO_PROBLEM)
  const { busy, run } = useBusy()
  const finish = useFinishSignIn()
  const signOutReason = useAppStore((s) => s.signOutReason)
  const authNotice = useAppStore((s) => s.authNotice)
  const clearAuthNotice = useAppStore((s) => s.clearAuthNotice)
  // Read once: the notice from a refused Telegram sign-in shows on this visit, then is gone
  const [notice] = useState(authNotice)
  useEffect(() => {
    if (notice) clearAuthNotice()
  }, [notice, clearAuthNotice])

  const next = params.get('next')
  const withNext = (path: string) => (next ? `${path}?next=${encodeURIComponent(next)}` : path)

  const submit = () =>
    run(async () => {
      const missing: Record<string, string> = {}
      if (!identifier.trim()) missing.identifier = 'Enter your phone number or email'
      if (!password.trim()) missing.password = 'Enter your password'
      if (Object.keys(missing).length) {
        setProblem({ code: 'INVALID_INPUT', fields: missing, message: null })
        return
      }
      setProblem(NO_PROBLEM)
      try {
        await signIn({ identifier: identifier.trim(), password })
        await finish()
      } catch (e) {
        setProblem(readProblem(e, ['identifier', 'password']))
        // The password is the part that was wrong (or may be); the identifier stays as typed
        setPassword('')
      }
    })

  return (
    <AuthFrame
      title="Sign in"
      intro="Welcome back. Use the phone number or email on your account."
      footer={
        <>
          <p>
            New to Raffle Win?{' '}
            <Link to={withNext('/signup')} className="font-semibold text-cloud underline underline-offset-4">
              Create an account
            </Link>
          </p>
        </>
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
        {notice && <FormNotice tone="info">{notice}</FormNotice>}
        {!notice && signOutReason === 'expired' && <FormNotice tone="info">You were signed out. Sign in again to carry on.</FormNotice>}

        <Field label="Phone number or email" htmlFor="signin-identifier" error={problem.fields.identifier}>
          <Input
            id="signin-identifier"
            name="username"
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="0803 123 4567 or you@example.com"
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            invalid={!!problem.fields.identifier}
            aria-invalid={!!problem.fields.identifier || undefined}
            autoFocus={!handed}
          />
        </Field>

        <PasswordField
          id="signin-password"
          label="Password"
          autoComplete="current-password"
          value={password}
          onChange={setPassword}
          error={problem.fields.password}
          autoFocus={!!handed}
        />

        <div className="-mt-1 flex justify-end">
          <Link
            to="/reset"
            state={{ identifier: identifier.trim() }}
            className="tap inline-flex items-center px-1 text-[14px] font-semibold text-mist underline underline-offset-4 hover:text-cloud"
          >
            Forgot password?
          </Link>
        </div>

        {problem.message && <FormNotice>{problem.message}</FormNotice>}

        <BouncyButton type="submit" size="lg" block loading={busy} icon={<LogIn size={18} aria-hidden />}>
          Sign in
        </BouncyButton>

        <LegacyHint />
      </form>
    </AuthFrame>
  )
}
