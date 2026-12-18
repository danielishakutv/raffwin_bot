import { LockKeyhole } from 'lucide-react'
import { useState } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { formatPhoneDisplay, isChallenge, validateEmail, validatePassword, validatePhone, type Challenge } from '@raffwin/shared'
import { setFirstPassword } from '@/api/account'
import { verifySignup } from '@/api/auth'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { toast } from '@/components/ui/toastStore'
import { useAppStore } from '@/store/useAppStore'
import { CodeStep } from './CodeStep'
import { useBusy, usePublicConfig } from './form'
import { NO_PROBLEM, readProblem, type Problem } from './problems'
import { AuthFrame, ContactInput, ContactKindPicker, FormNotice, PasswordField, type ContactKind } from './ui'

/**
 * /set-password (signed in, docs/WEB-APP-SPEC.md 1.5.3 and 8.1.11): an
 * account from the Telegram days that was opened inside Telegram and has no
 * password yet. Nothing else in the app opens until it has one (the guards
 * send it here), because without a password the account cannot be reached
 * once Telegram sign-in ends. An account with no phone or email also verifies
 * one here, with a code.
 */
export function SetPasswordPage() {
  const navigate = useNavigate()
  const profile = useAppStore((s) => s.profile)
  const signOut = useAppStore((s) => s.signOut)
  const config = usePublicConfig()
  const [password, setPassword] = useState('')
  const [kind, setKind] = useState<ContactKind>('phone')
  const [identifier, setIdentifier] = useState('')
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [problem, setProblem] = useState<Problem>(NO_PROBLEM)
  const [down, setDown] = useState({ phone: false, email: false })
  const [challenge, setChallenge] = useState<Challenge | null>(null)
  const { busy, run } = useBusy()
  const leaving = useBusy()

  if (!profile) return null
  if (profile.hasPassword && !challenge) return <Navigate to="/" replace />

  const needsContact = !profile.phoneVerified && !profile.emailVerified
  const signInName = profile.phoneVerified && profile.phone ? formatPhoneDisplay(profile.phone) : profile.emailVerified ? profile.email : null
  const unavailable = { phone: down.phone || config?.signup.phone === false, email: down.email || config?.signup.email === false }
  const shownKind: ContactKind = unavailable[kind] && !unavailable[kind === 'phone' ? 'email' : 'phone'] ? (kind === 'phone' ? 'email' : 'phone') : kind
  const local = {
    identifier: needsContact ? (shownKind === 'phone' ? validatePhone(identifier) : validateEmail(identifier)) : null,
    password: validatePassword(password, needsContact ? identifier : (profile.phone ?? profile.email)),
  }
  const fieldError = (name: 'identifier' | 'password') => problem.fields[name] ?? (touched[name] ? local[name] : null)

  /** The account has its password: load it again (the session was renewed) and carry on into the app */
  const done = async () => {
    toast.success('Password saved. You can now sign in on any phone or computer.')
    await useAppStore.getState().afterSignIn()
    navigate('/', { replace: true })
  }

  const submit = () =>
    run(async () => {
      setTouched({ identifier: true, password: true })
      if (local.identifier || local.password) return
      setProblem(NO_PROBLEM)
      try {
        const result = await setFirstPassword({ password, ...(needsContact ? { identifier: identifier.trim() } : {}) })
        if (isChallenge(result)) setChallenge(result)
        else await done()
      } catch (e) {
        const p = readProblem(e, ['identifier', 'password'])
        if (p.code === 'ALREADY_REGISTERED') {
          // Set already (another tab or device): nothing left to do here
          await useAppStore.getState().refreshProfile()
          navigate('/', { replace: true })
          return
        }
        if (p.code === 'NOT_READY' && needsContact) {
          setDown((d) => ({ ...d, [shownKind]: true }))
          setKind(shownKind === 'phone' ? 'email' : 'phone')
          setIdentifier('')
        }
        setProblem(p)
      }
    })

  if (challenge) {
    return (
      <AuthFrame title="Enter your code" intro="One last step: this proves the number or email is yours.">
        <CodeStep
          challenge={challenge}
          onChallenge={setChallenge}
          submitLabel="Save my password"
          onChangeDestination={() => setChallenge(null)}
          onSubmit={async (code) => {
            await verifySignup({ challengeId: challenge.challengeId, code })
            await done()
          }}
        />
      </AuthFrame>
    )
  }

  const first = profile.fullName.trim().split(/\s+/)[0] || 'there'
  return (
    <AuthFrame
      title="Set a password to keep your account"
      intro={
        <>
          Hi {first}. Raffle Win now lives on the web. With a password you can sign in on any phone or computer
          {signInName ? (
            <>
              {' '}
              with <span className="font-semibold text-cloud">{signInName}</span>
            </>
          ) : null}
          . Your Raffs, entries and history stay as they are.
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
        {needsContact && (
          <>
            <p className="text-[14px] leading-6 text-mist">Your account has no phone number or email yet. Add one to sign in with; we send it a code first.</p>
            <ContactKindPicker
              legend="Sign in with"
              value={shownKind}
              onChange={(k) => {
                setKind(k)
                setIdentifier('')
                setProblem(NO_PROBLEM)
              }}
              unavailable={unavailable}
            />
            <ContactInput
              id="first-identifier"
              kind={shownKind}
              value={identifier}
              onChange={setIdentifier}
              onBlur={() => setTouched((t) => ({ ...t, identifier: true }))}
              error={fieldError('identifier')}
            />
          </>
        )}

        <PasswordField
          id="first-password"
          label="Choose a password"
          autoComplete="new-password"
          value={password}
          onChange={setPassword}
          onBlur={() => setTouched((t) => ({ ...t, password: true }))}
          error={fieldError('password')}
          strength
          identifier={needsContact ? identifier : (profile.phone ?? profile.email ?? undefined)}
          autoFocus={!needsContact}
        />

        {problem.message && <FormNotice>{problem.message}</FormNotice>}

        <BouncyButton type="submit" size="lg" block loading={busy} icon={<LockKeyhole size={18} aria-hidden />}>
          Save my password
        </BouncyButton>

        <BouncyButton variant="ghost" size="sm" sfx="click" loading={leaving.busy} className="self-center" onClick={() => void leaving.run(() => signOut())}>
          Not now, sign out
        </BouncyButton>
      </form>
    </AuthFrame>
  )
}
