import { Phone, ShieldCheck } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { isChallenge, validateEmail, validatePassword, validatePhone, type Challenge, type ClaimCheck } from '@raffwin/shared'
import { checkClaim, completeClaim, verifySignup } from '@/api/auth'
import { BootProblem } from '@/components/ui/BootProblem'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { RaffsCoin } from '@/components/ui/RaffsCoin'
import { Spinner } from '@/components/ui/Spinner'
import { toast } from '@/components/ui/toastStore'
import { formatInt } from '@/services/format'
import { takeLinkToken } from '@/services/launch'
import { useAppStore } from '@/store/useAppStore'
import { CodeStep } from './CodeStep'
import { useBusy, useFinishSignIn, usePublicConfig } from './form'
import { NO_PROBLEM, readProblem, type Problem } from './problems'
import { AuthFrame, ContactInput, ContactKindPicker, FormNotice, PasswordField, type ContactKind } from './ui'

/**
 * The claim token from https://<app>/claim#t=<token> (spec 8.1.13). launch.ts
 * took it off the address before the first render and hands it out once; it
 * is held here, in memory, for as long as this page load needs it (a retry
 * after a network failure, React mounting the screen twice in development).
 */
let heldToken: string | null | undefined
function claimToken(): string | null {
  if (heldToken === undefined) heldToken = takeLinkToken()
  return heldToken
}

type View =
  | { kind: 'loading' }
  | { kind: 'no_link' }
  | { kind: 'failed'; message: string; retry: boolean }
  | { kind: 'set_up' }
  | { kind: 'ready'; check: ClaimCheck }
  | { kind: 'code'; check: ClaimCheck; challenge: Challenge }

/**
 * /claim (docs/WEB-APP-SPEC.md 1.5.2): a player from the Telegram days opens
 * the link the old bot sent, sees whose account it is and what it holds, sets
 * a password (and, when the account has no phone or email yet, verifies one
 * with a code). Everything stays on the same account.
 */
export function ClaimPage() {
  const [view, setView] = useState<View>({ kind: 'loading' })
  const auth = useAppStore((s) => s.auth)
  const bootError = useAppStore((s) => s.bootError)

  const load = useCallback(async () => {
    const token = claimToken()
    if (!token) {
      setView({ kind: 'no_link' })
      return
    }
    setView({ kind: 'loading' })
    try {
      setView({ kind: 'ready', check: await checkClaim({ token }) })
    } catch (e) {
      const p = readProblem(e)
      if (p.code === 'ALREADY_REGISTERED') setView({ kind: 'set_up' })
      // A token of the wrong shape (cut off when copied): the same as having no link, in plain words
      else if (p.code === 'INVALID_INPUT') setView({ kind: 'no_link' })
      else if (p.code === 'SERVER_ERROR' || p.code === 'RATE_LIMITED' || p.code === null) setView({ kind: 'failed', message: p.message ?? '', retry: true })
      else setView({ kind: 'failed', message: p.message ?? 'This link does not work.', retry: false })
    }
  }, [])

  useEffect(() => {
    // Checks the link once the screen is up
    void load()
  }, [load])

  // Boot is still deciding whether someone is signed in here: wait, so the form never shows over a session
  if (view.kind === 'loading' || (auth === 'unknown' && (view.kind === 'ready' || view.kind === 'code'))) {
    return (
      <AuthFrame title="Your Raffle Win account" intro="Checking your link...">
        <div className="flex justify-center py-10">
          {/* Boot could not reach the server: say why, with its retry, instead of spinning with no end */}
          {view.kind !== 'loading' && bootError ? <BootProblem message={bootError} /> : <Spinner className="h-8 w-8 text-grape-2" />}
        </div>
      </AuthFrame>
    )
  }

  if (view.kind === 'no_link' || view.kind === 'failed' || view.kind === 'set_up') {
    const message =
      view.kind === 'set_up'
        ? 'This account is already set up. Sign in with its phone number or email and password.'
        : view.kind === 'failed'
          ? view.message
          : 'This link is incomplete or was already used. Open the newest link from the Raffle Win bot on Telegram, or create your account with the same phone number: your Raffs come with you.'
    return (
      <AuthFrame title="Your Raffle Win account">
        <div className="flex flex-col gap-4">
          <FormNotice tone={view.kind === 'set_up' ? 'info' : 'error'}>{message}</FormNotice>
          {view.kind === 'failed' && view.retry && (
            <BouncyButton size="lg" block onClick={() => void load()}>
              Try again
            </BouncyButton>
          )}
          <Link to="/signin" className="tap flex h-12 items-center justify-center rounded-field bg-brand font-display font-bold text-white shadow-glow">
            Sign in
          </Link>
          {view.kind !== 'set_up' && (
            <Link to="/signup" className="tap flex h-12 items-center justify-center rounded-field surface-2 font-display font-bold text-cloud">
              Create my account
            </Link>
          )}
        </div>
      </AuthFrame>
    )
  }

  // A session already lives in this browser: finishing the claim would silently replace it with the
  // link's account (and a link can be sent by anyone who has one). Ask first.
  if (auth === 'signed_in' && (view.kind === 'ready' || view.kind === 'code')) {
    return <SignedInElsewhere check={view.check} />
  }

  if (view.kind === 'code') {
    return <ClaimCode challenge={view.challenge} onChallenge={(challenge) => setView({ ...view, challenge })} onBack={() => setView({ kind: 'ready', check: view.check })} />
  }

  return <ClaimForm check={view.check} onChallenge={(challenge) => setView({ kind: 'code', check: view.check, challenge })} />
}

/**
 * This browser is signed in, and the link is for an account from the Telegram
 * days. Claiming it would sign this browser into that account instead, so the
 * player chooses: sign out and carry on, or keep the account they are in.
 */
function SignedInElsewhere({ check }: { check: ClaimCheck }) {
  const navigate = useNavigate()
  const me = useAppStore((s) => s.profile?.username ?? null)
  const signOut = useAppStore((s) => s.signOut)
  const { busy, run } = useBusy()
  const owner = check.name.trim() || 'another player'
  return (
    <AuthFrame title="You are already signed in" intro={`This browser is signed in${me ? ` as @${me}` : ''}. The link is for the account of ${owner}.`}>
      <div className="flex flex-col gap-4">
        <FormNotice tone="info">
          To set up that account here, sign out first. If you did not expect this link, keep your own account and ignore it.
        </FormNotice>
        <BouncyButton size="lg" block loading={busy} onClick={() => void run(signOut)}>
          Sign out and continue
        </BouncyButton>
        <BouncyButton variant="secondary" size="lg" block disabled={busy} onClick={() => navigate('/', { replace: true })}>
          Keep my account
        </BouncyButton>
      </div>
    </AuthFrame>
  )
}

/** Whose account, what it holds, and the password (plus a contact when it has none) */
function ClaimForm({ check, onChallenge }: { check: ClaimCheck; onChallenge: (c: Challenge) => void }) {
  const finish = useFinishSignIn()
  const config = usePublicConfig()
  const [password, setPassword] = useState('')
  const [kind, setKind] = useState<ContactKind>('phone')
  const [identifier, setIdentifier] = useState('')
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [problem, setProblem] = useState<Problem>(NO_PROBLEM)
  const [down, setDown] = useState({ phone: false, email: false })
  const { busy, run } = useBusy()

  const unavailable = { phone: down.phone || config?.signup.phone === false, email: down.email || config?.signup.email === false }
  const shownKind: ContactKind = unavailable[kind] && !unavailable[kind === 'phone' ? 'email' : 'phone'] ? (kind === 'phone' ? 'email' : 'phone') : kind
  const local = {
    identifier: check.needsContact ? (shownKind === 'phone' ? validatePhone(identifier) : validateEmail(identifier)) : null,
    password: validatePassword(password, check.needsContact ? identifier : null),
  }
  const fieldError = (name: 'identifier' | 'password') => problem.fields[name] ?? (touched[name] ? local[name] : null)

  const submit = () =>
    run(async () => {
      setTouched({ identifier: true, password: true })
      if (local.identifier || local.password) return
      const token = claimToken()
      if (!token) {
        setProblem({ code: null, fields: {}, message: 'The link was lost when the page reloaded. Open it again from the message.' })
        return
      }
      setProblem(NO_PROBLEM)
      try {
        const result = await completeClaim({ token, password, ...(check.needsContact ? { identifier: identifier.trim() } : {}) })
        if (isChallenge(result)) {
          onChallenge(result)
          return
        }
        heldToken = null
        toast.success('Your account is ready. Your Raffs and history are all here.')
        await finish('/')
      } catch (e) {
        const p = readProblem(e, ['identifier', 'password'])
        if (p.code === 'NOT_READY' && check.needsContact) {
          setDown((d) => ({ ...d, [shownKind]: true }))
          setKind(shownKind === 'phone' ? 'email' : 'phone')
          setIdentifier('')
        }
        setProblem(p)
      }
    })

  const first = check.name.trim() || 'there'
  return (
    <AuthFrame
      title={`Welcome back, ${first}`}
      intro="Raffle Win has moved from Telegram to the web. Set a password to keep your account, with everything in it."
    >
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="surface flex flex-col gap-3 rounded-card p-4">
          <p className="flex items-center gap-2 text-[13px] font-semibold text-mist">
            <ShieldCheck size={16} aria-hidden className="text-mint" />
            {first}'s account
          </p>
          <p className="flex items-center gap-2 font-display text-[22px] font-bold">
            <RaffsCoin size={26} />
            <span className="nums">{formatInt(check.balance)}</span>
            <span className="text-[15px] font-semibold text-mist">Raffs</span>
          </p>
          {check.maskedPhone && (
            <p className="flex items-center gap-2 text-[14px] text-mist">
              <Phone size={16} aria-hidden />
              <span>
                You will sign in with <span className="nums font-semibold text-cloud">{check.maskedPhone}</span>
              </span>
            </p>
          )}
        </div>

        {check.needsContact && (
          <>
            <p className="text-[14px] leading-6 text-mist">
              Your account has no phone number or email yet. Add one to sign in with; we send it a code first.
            </p>
            <ContactKindPicker legend="Sign in with" value={shownKind} onChange={(k) => {
                setKind(k)
                setIdentifier('')
                setProblem(NO_PROBLEM)
              }} unavailable={unavailable} />
            <ContactInput
              id="claim-identifier"
              kind={shownKind}
              value={identifier}
              onChange={setIdentifier}
              onBlur={() => setTouched((t) => ({ ...t, identifier: true }))}
              error={fieldError('identifier')}
            />
          </>
        )}

        <PasswordField
          id="claim-password"
          label="Choose a password"
          autoComplete="new-password"
          value={password}
          onChange={setPassword}
          onBlur={() => setTouched((t) => ({ ...t, password: true }))}
          error={fieldError('password')}
          strength
          identifier={check.needsContact ? identifier : undefined}
          autoFocus={!check.needsContact}
        />

        {problem.message && <FormNotice>{problem.message}</FormNotice>}

        <BouncyButton type="submit" size="lg" block loading={busy}>
          Keep my account
        </BouncyButton>
      </form>
    </AuthFrame>
  )
}

/** The account had no contact: the code to the one just typed finishes the claim (in /auth/signup/verify) */
function ClaimCode({ challenge, onChallenge, onBack }: { challenge: Challenge; onChallenge: (c: Challenge) => void; onBack: () => void }) {
  const finish = useFinishSignIn()
  return (
    <AuthFrame title="Enter your code" intro="One last step: this proves the number or email is yours.">
      <CodeStep
        challenge={challenge}
        onChallenge={onChallenge}
        submitLabel="Keep my account"
        onChangeDestination={onBack}
        onSubmit={async (code) => {
          await verifySignup({ challengeId: challenge.challengeId, code })
          heldToken = null
          toast.success('Your account is ready. Your Raffs and history are all here.')
          await finish('/')
        }}
      />
    </AuthFrame>
  )
}
