/**
 * Admin sign-in (docs/WEB-APP-SPEC.md 4.1, 5.5, 8.4): the master password,
 * the admin username and password, then the second step the server names,
 * strongest first:
 *   totp      the 6 digits from the admin's authenticator app, or a recovery code
 *   email     a 6-digit code sent to the admin's email
 *   telegram  a 6-digit code from the old bot (offered only while it still runs)
 *   enrol     no second step exists yet: set up an authenticator now (QR drawn
 *             here, the key also shown as text) and enter its first code
 * A full sign-in can trust this browser; a trusted browser then asks for the
 * admin password only (TrustedStep). "Forgot password?" sends a one-time link
 * to the admin's email.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { KeyRound, Lock, Mail, ShieldCheck, Smartphone } from 'lucide-react'
import type { AdminWebLoginChallenge } from '@raffwin/shared/admin-types'
import { recoveryCode as recoveryCodeSchema } from '@raffwin/shared/admin-web'
import { errorMessage } from '@/api/errors'
import { useNow } from '@/hooks/useNow'
import { browserDevice, browserDeviceSignIn, forgetBrowserDevice, requestReset, webLoginStart, webLoginVerify, type SecondStepAnswer } from './adminSession'
import { CodeInput, type CodeInputHandle } from './CodeInput'
import { EnvBadge } from './EnvBadge'
import { QrCode } from './QrCode'
import { CopyButton } from './secrets'
import { Button, Check, Err, Field, Notice, PasswordInput, TextInput } from './ui'

type View = 'form' | 'forgot'

export function WebSignIn({ reason }: { reason: string | null }) {
  const [trusted, setTrusted] = useState(browserDevice)
  const [view, setView] = useState<View>('form')
  const [form, setForm] = useState({ master: '', username: '', password: '' })
  const [challenge, setChallenge] = useState<AdminWebLoginChallenge | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const start = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    if (!form.master.trim() || !form.username.trim() || !form.password.trim()) {
      setError('Fill in all three: the master password, your username and your password.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      // Spaces around a secret (copy and paste, phone keyboards) are not part of it; the API trims too
      setChallenge(await webLoginStart({ master: form.master.trim(), username: form.username.trim(), password: form.password.trim() }))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const icon = challenge ? challenge.method === 'email' ? <Mail size={20} /> : <Smartphone size={20} /> : <Lock size={20} />

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center overflow-auto bg-neutral-50 p-4 font-body text-black antialiased">
      <div className="admin-in w-full max-w-sm rounded-2xl border border-black/15 bg-white p-6 shadow-[0_20px_50px_-30px_rgba(0,0,0,0.5)]">
        <div className="text-center">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-black text-white">{icon}</span>
          <h1 className="mt-4 text-[18px] font-extrabold">Raffle Win admin</h1>
          <EnvBadge className="mt-2" />
        </div>
        {reason && !challenge && view === 'form' && <Notice className="mt-4">{reason}</Notice>}
        {/* A failed "Send a new code" is reported here, above the code step */}
        {challenge && <Err message={error} className="mt-4" />}
        {view === 'forgot' ? (
          <ForgotStep username={form.username} onBack={() => setView('form')} />
        ) : trusted && !challenge ? (
          <TrustedStep
            name={trusted.name}
            onFull={(forget) => {
              if (forget) forgetBrowserDevice()
              setTrusted(null)
            }}
            onLost={() => setTrusted(null)}
          />
        ) : challenge ? (
          <SecondStep
            challenge={challenge}
            onResend={() => void start()}
            resending={busy}
            onBack={() => {
              setChallenge(null)
              setError(null)
            }}
          />
        ) : (
          <form className="mt-5 grid gap-3" onSubmit={(e) => void start(e)} noValidate>
            <Field label="Master password">
              <PasswordInput autoComplete="off" value={form.master} onChange={(e) => setForm({ ...form, master: e.target.value })} autoFocus />
            </Field>
            <Field label="Admin username">
              <TextInput autoComplete="username" autoCapitalize="off" spellCheck={false} value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
            </Field>
            <Field label="Password">
              <PasswordInput autoComplete="current-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
            </Field>
            <Err message={error} />
            <Button type="submit" variant="solid" className="mt-1 w-full" busy={busy}>
              Continue
            </Button>
            <p className="text-center text-[12px] leading-snug text-neutral-500">Next you confirm it is you with a second step: a code from your authenticator app, email or Telegram.</p>
            <Button
              variant="ghost"
              size="sm"
              className="mx-auto"
              onClick={() => {
                setError(null)
                setView('forgot')
              }}
            >
              Forgot password?
            </Button>
          </form>
        )}
      </div>
    </div>
  )
}

/** A trusted browser: the admin password only. Losing the trust (5 wrong tries, revoked, at risk) falls back to the full form. */
function TrustedStep({ name, onFull, onLost }: { name: string; onFull: (forget: boolean) => void; onLost: () => void }) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (!password.trim()) {
      setError('Enter your admin password.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await browserDeviceSignIn(password.trim())
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
      // The API ended the trust: the full form takes over, with the reason kept above it
      if (!browserDevice()) onLost()
    }
  }
  return (
    <form className="mt-5 grid gap-3" onSubmit={(e) => void submit(e)}>
      <p className="flex items-center justify-center gap-1.5 text-center text-[13.5px] text-neutral-700">
        <ShieldCheck size={15} /> Trusted browser of <b className="text-black">{name}</b>
      </p>
      <Field label="Your admin password">
        <PasswordInput autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <Err message={error} />
      <Button type="submit" variant="solid" className="w-full" busy={busy} icon={<KeyRound size={15} />}>
        Unlock the admin
      </Button>
      <div className="flex flex-wrap justify-between gap-2">
        <Button variant="ghost" size="sm" onClick={() => onFull(false)}>
          Use the full sign-in
        </Button>
        <Button variant="ghost" size="sm" onClick={() => onFull(true)}>
          Stop trusting this browser
        </Button>
      </div>
      <p className="text-center text-[11.5px] leading-snug text-neutral-500">Five wrong passwords in a row and this browser is no longer trusted.</p>
    </form>
  )
}

const LEAD: Record<AdminWebLoginChallenge['method'], (sentTo: string) => string> = {
  totp: () => 'Open your authenticator app and enter the 6-digit code for Raffle Win admin.',
  email: (to) => `We emailed a 6-digit code to ${to}. It can take a minute to arrive; check spam too.`,
  telegram: (to) => `The old Raffle Win bot sent a 6-digit code to ${to} in Telegram. Open the bot chat and enter it here.`,
  enrol: () => 'Your account has no second sign-in step yet. Set up an authenticator app now to finish signing in.',
}

function SecondStep({ challenge, onResend, resending, onBack }: { challenge: AdminWebLoginChallenge; onResend: () => void; resending: boolean; onBack: () => void }) {
  const [code, setCode] = useState('')
  const [useRecovery, setUseRecovery] = useState(false)
  const [recovery, setRecovery] = useState('')
  const [trust, setTrust] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const now = useNow(1000)
  const left = Math.max(0, challenge.expiresAt - now)
  const expired = left === 0
  const codeBox = useRef<CodeInputHandle>(null)
  const { method } = challenge
  const sends = method === 'email' || method === 'telegram'

  // A new code (resend) starts clean
  useEffect(() => {
    setCode('')
    setRecovery('')
    setError(null)
    codeBox.current?.reset()
    codeBox.current?.focus()
  }, [challenge.challengeId])

  const verify = async (answer: SecondStepAnswer) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      // Success unlocks the session; AdminScreen then renders the admin
      await webLoginVerify(challenge.challengeId, answer, trust)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (useRecovery) {
      const parsed = recoveryCodeSchema.safeParse(recovery)
      if (!parsed.success) {
        setError(parsed.error.issues[0]?.message ?? 'A recovery code is 10 letters and digits.')
        return
      }
      void verify({ recoveryCode: parsed.data })
      return
    }
    if (!/^\d{6}$/.test(code)) {
      setError('Enter the 6-digit code.')
      return
    }
    void verify({ code })
  }

  const mm = Math.floor(left / 60_000)
  const ss = Math.floor((left % 60_000) / 1000)

  return (
    <form className="mt-5 grid gap-3" onSubmit={submit} noValidate>
      <p className="text-center text-[13.5px] leading-relaxed text-neutral-700">{LEAD[method](challenge.sentTo ?? 'you')}</p>
      {method === 'enrol' && challenge.enrol && <EnrolHelp secret={challenge.enrol.secret} uri={challenge.enrol.otpauthUri} />}
      <Check checked={trust} onChange={setTrust}>
        Trust this browser: next time only my password is asked
      </Check>
      {useRecovery ? (
        <Field label="Recovery code" hint="One of the ten codes you saved when you set up the authenticator. Each works once.">
          <TextInput
            autoFocus
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            placeholder="ABCDE-12345"
            className="h-12 text-center font-mono text-[18px] font-bold tracking-[0.15em]"
            value={recovery}
            disabled={expired}
            onChange={(e) => setRecovery(e.target.value)}
          />
        </Field>
      ) : (
        <Field label={method === 'enrol' ? 'First code from the app' : method === 'totp' ? 'Code from your authenticator' : 'Code'} aside={expired ? 'expired' : `valid ${mm}:${String(ss).padStart(2, '0')}`}>
          <CodeInput ref={codeBox} label="6-digit code" autoFocus value={code} onChange={setCode} onComplete={(d) => void verify({ code: d })} disabled={expired} busy={busy} />
        </Field>
      )}
      <Err message={error} />
      {expired && <Notice>This step has expired. Start again with your details.</Notice>}
      <Button type="submit" variant="solid" className="w-full" busy={busy} disabled={expired || (useRecovery ? !recovery.trim() : code.length !== 6)} icon={<KeyRound size={15} />}>
        {method === 'enrol' ? 'Finish set-up and sign in' : 'Unlock the admin'}
      </Button>
      <div className="flex flex-wrap justify-between gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>
          Use different details
        </Button>
        {sends && (
          <Button variant="ghost" size="sm" busy={resending} onClick={onResend}>
            Send a new code
          </Button>
        )}
        {method === 'totp' && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setUseRecovery(!useRecovery)
              setError(null)
            }}
          >
            {useRecovery ? 'Use the app code' : 'Use a recovery code'}
          </Button>
        )}
      </div>
      <p className="text-center text-[11.5px] leading-snug text-neutral-500">Five wrong tries end this step; then start again with your details.</p>
    </form>
  )
}

/** The authenticator set-up inside sign-in: the QR (drawn here) and the same key as text */
function EnrolHelp({ secret, uri }: { secret: string; uri: string }) {
  return (
    <div className="grid gap-3 rounded-xl border border-black/15 p-3">
      <ol className="grid list-decimal gap-1 pl-5 text-[12.5px] leading-snug text-neutral-700">
        <li>Install an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password or similar).</li>
        <li>In the app, add an account and scan this code.</li>
        <li>Enter the 6-digit code the app shows.</li>
      </ol>
      <QrCode value={uri} label="QR code to add Raffle Win admin to your authenticator app" className="mx-auto" />
      <div>
        <p className="text-[11.5px] font-semibold text-neutral-600">Cannot scan? Type this key into the app:</p>
        <p className="mt-1 select-all break-all rounded-lg bg-neutral-100 px-3 py-2 text-center font-mono text-[13.5px] font-bold tracking-wider">{secret}</p>
        <CopyButton value={secret} label="Copy key" className="mt-2" />
      </div>
      <p className="text-[11.5px] leading-snug text-neutral-500">After this you get ten recovery codes, shown once. Keep them safe.</p>
    </div>
  )
}

/** Forgot password: a one-time link by email. The answer is the same whether or not the username exists. */
function ForgotStep({ username, onBack }: { username: string; onBack: () => void }) {
  const [name, setName] = useState(username)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (!name.trim()) {
      setError('Enter your admin username.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await requestReset(name.trim())
      setSent(true)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }
  if (sent)
    return (
      <div className="mt-5 grid gap-3">
        <Notice tone="success">If that username has an email on record, a reset link is on its way. It works once, for 15 minutes.</Notice>
        <p className="text-[12.5px] leading-snug text-neutral-600">
          No email? Your account may have no email yet, or email may not be set up on this server. Ask a super admin to reset your password from the Admins tab.
        </p>
        <Button className="w-full" onClick={onBack}>
          Back to sign in
        </Button>
      </div>
    )
  return (
    <form className="mt-5 grid gap-3" onSubmit={(e) => void submit(e)} noValidate>
      <p className="text-center text-[13.5px] leading-relaxed text-neutral-700">We email a one-time link to the address on your admin account.</p>
      <Field label="Admin username">
        <TextInput autoFocus autoComplete="username" autoCapitalize="off" spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Err message={error} />
      <Button type="submit" variant="solid" className="w-full" busy={busy} icon={<Mail size={15} />}>
        Email me a reset link
      </Button>
      <Button variant="ghost" size="sm" className="mx-auto" onClick={onBack}>
        Back to sign in
      </Button>
    </form>
  )
}
