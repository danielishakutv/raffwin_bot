/**
 * Forgotten password (docs/WEB-APP-SPEC.md 4.1, 8.4.4): opened from the
 * one-time link emailed by "Forgot password?" (<admin>/reset#t=<token>; the
 * token never reaches a server log because it rides in the fragment).
 * The admin sets a new admin password; a super admin may also set a new master
 * password. An account with an authenticator must give a code from it, or a
 * recovery code. Afterwards every session and trusted browser of theirs is
 * signed out.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { KeyRound } from 'lucide-react'
import type { AdminResetInfo } from '@raffwin/shared/admin-types'
import { recoveryCode as recoveryCodeSchema } from '@raffwin/shared/admin-web'
import { ApiError, errorMessage } from '@/api/errors'
import { checkReset, completeReset, hasPendingReset } from './adminSession'
import { EnvBadge } from './EnvBadge'
import { Badge, Button, Card, Err, Field, Notice, PasswordInput, Segmented, TextInput } from './ui'

type What = 'password' | 'master' | 'both'
type Proof = 'totp' | 'recovery'
const MIN = 12

/** Shown instead of the sign-in; onClose goes on to it */
export function AdminReset({ onClose }: { onClose: () => void }) {
  const [info, setInfo] = useState<AdminResetInfo | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [what, setWhat] = useState<What>('password')
  const [password, setPassword] = useState('')
  const [password2, setPassword2] = useState('')
  const [master, setMaster] = useState('')
  const [master2, setMaster2] = useState('')
  const [proof, setProof] = useState<Proof>('totp')
  const [totp, setTotp] = useState('')
  const [recovery, setRecovery] = useState('')
  const [fields, setFields] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ passwordChanged: boolean; masterChanged: boolean } | null>(null)

  useEffect(() => {
    if (!hasPendingReset()) {
      setLoadError('This reset link is incomplete. Open it again from the email, or ask for a new one with "Forgot password?" on the sign-in page.')
      return
    }
    checkReset().then(setInfo, (e: unknown) => setLoadError(errorMessage(e)))
  }, [])

  const wantPassword = what !== 'master'
  const wantMaster = !!info?.canResetMaster && what !== 'password'
  const needsTotp = !!info?.needsTotp
  const problems: Record<string, string> = {}
  if (wantPassword) {
    if (password.trim().length < MIN) problems.password = `Use at least ${MIN} characters`
    else if (password2 && password.trim() !== password2.trim()) problems.password2 = 'The two do not match'
  }
  if (wantMaster) {
    if (master.trim().length < MIN) problems.master = `Use at least ${MIN} characters`
    else if (master2 && master.trim() !== master2.trim()) problems.master2 = 'The two do not match'
    else if (wantPassword && master.trim() === password.trim()) problems.master = 'Use a different one from your own password'
  }
  const recoveryParsed = recoveryCodeSchema.safeParse(recovery)
  if (needsTotp) {
    if (proof === 'totp' && totp && !/^\d{6}$/.test(totp)) problems.totp = 'Enter the 6-digit code'
    if (proof === 'recovery' && recovery && !recoveryParsed.success) problems.recoveryCode = 'A recovery code is 10 letters and digits'
  }
  const proofReady = !needsTotp || (proof === 'totp' ? /^\d{6}$/.test(totp) : recoveryParsed.success)
  const complete = (!wantPassword || password2.trim() === password.trim()) && (!wantMaster || master2.trim() === master.trim())
  const ready = Object.keys(problems).length === 0 && complete && proofReady

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!ready || busy) return
    setBusy(true)
    setError(null)
    setFields({})
    try {
      setDone(
        await completeReset({
          ...(wantPassword ? { password: password.trim() } : {}),
          ...(wantMaster ? { master: master.trim() } : {}),
          ...(needsTotp && proof === 'totp' ? { totp } : {}),
          ...(needsTotp && proof === 'recovery' && recoveryParsed.success ? { recoveryCode: recoveryParsed.data } : {}),
        }),
      )
    } catch (err) {
      setError(errorMessage(err))
      if (err instanceof ApiError && err.fields) setFields(err.fields)
    } finally {
      setBusy(false)
    }
  }

  const envName = info ? (info.live ? 'LIVE' : 'TEST') : null
  return (
    <div className="fixed inset-0 z-40 overflow-y-auto bg-neutral-50 font-body text-black antialiased">
      <div className="mx-auto flex min-h-full max-w-md flex-col justify-center gap-4 p-4">
        <div className="flex items-center gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-black text-white">
            <KeyRound size={20} />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="text-[20px] font-extrabold leading-tight tracking-tight">Reset password</h1>
            <p className="text-[12.5px] text-neutral-600">Raffle Win admin, from the link we emailed you</p>
          </div>
          <EnvBadge />
        </div>

        {loadError ? (
          <Card>
            <Err message={loadError} />
            <Button className="mt-3 w-full" onClick={() => onClose()}>
              Go to sign in
            </Button>
          </Card>
        ) : !info ? (
          <Card>
            <p className="text-[13px] text-neutral-600" role="status">
              Checking the link...
            </p>
          </Card>
        ) : done ? (
          <Card title="Done">
            <Notice tone="success">
              {done.passwordChanged && done.masterChanged
                ? `Your admin password and the ${envName} master password are changed.`
                : done.masterChanged
                  ? `The ${envName} master password is changed.`
                  : 'Your admin password is changed.'}
            </Notice>
            <ul className="mt-3 grid list-disc gap-1.5 pl-5 text-[13px] leading-snug text-neutral-700">
              <li>Every admin session and trusted browser of yours was signed out. Sign in again with the new password.</li>
              {info.username && (
                <li>
                  Your admin username is <b className="font-semibold text-black">{info.username}</b>.
                </li>
              )}
              {done.masterChanged && <li>The other admins were told the master password changed. Give them the new one yourself, privately.</li>}
            </ul>
            <Button variant="solid" className="mt-4 w-full" onClick={() => onClose()}>
              Go to sign in
            </Button>
          </Card>
        ) : (
          <Card
            title={
              <span className="flex flex-wrap items-center gap-2">
                {info.name} <Badge tone={info.live ? 'solid' : 'outline'}>{envName}</Badge>
              </span>
            }
            subtitle={`This link works once, within ${info.expiresInMinutes} minutes of the email.`}
          >
            <form className="grid gap-3.5" onSubmit={(e) => void submit(e)} noValidate>
              {info.username && (
                <p className="rounded-lg bg-neutral-100 px-3 py-2 text-[13px]">
                  Your admin username: <b className="font-semibold">{info.username}</b>
                </p>
              )}
              {info.canResetMaster && (
                <Field label="What to reset" group>
                  <Segmented<What>
                    size="sm"
                    value={what}
                    onChange={setWhat}
                    options={[
                      { value: 'password', label: 'My password' },
                      { value: 'master', label: 'Master password' },
                      { value: 'both', label: 'Both' },
                    ]}
                  />
                </Field>
              )}
              {wantPassword && (
                <>
                  <Field label="New admin password" hint={`At least ${MIN} characters.`} error={(password && problems.password) || fields.password}>
                    <PasswordInput autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} invalid={!!(password && problems.password)} />
                  </Field>
                  <Field label="Type it again" error={problems.password2}>
                    <PasswordInput autoComplete="new-password" value={password2} onChange={(e) => setPassword2(e.target.value)} invalid={!!problems.password2} />
                  </Field>
                </>
              )}
              {wantMaster && (
                <>
                  <Field
                    label={`New ${envName} master password`}
                    hint="Every admin needs it for a full sign-in. The others are told it changed, not what it is."
                    error={(master && problems.master) || fields.master}
                  >
                    <PasswordInput autoComplete="new-password" value={master} onChange={(e) => setMaster(e.target.value)} invalid={!!(master && problems.master)} />
                  </Field>
                  <Field label="Type it again" error={problems.master2}>
                    <PasswordInput autoComplete="new-password" value={master2} onChange={(e) => setMaster2(e.target.value)} invalid={!!problems.master2} />
                  </Field>
                </>
              )}
              {needsTotp && (
                <div className="grid gap-2 rounded-lg border border-black/15 p-3">
                  <p className="text-[12.5px] font-semibold">Your account has an authenticator app, so a code from it is needed too.</p>
                  <Segmented<Proof>
                    size="sm"
                    value={proof}
                    onChange={setProof}
                    options={[
                      { value: 'totp', label: 'App code' },
                      { value: 'recovery', label: 'Recovery code' },
                    ]}
                  />
                  {proof === 'totp' ? (
                    <Field label="6-digit code from the app" error={problems.totp ?? fields.totp}>
                      <TextInput
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        className="text-center font-mono text-[18px] font-bold tracking-[0.3em]"
                        value={totp}
                        onChange={(e) => setTotp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      />
                    </Field>
                  ) : (
                    <Field label="Recovery code" hint="One of the ten you saved; each works once." error={problems.recoveryCode ?? fields.recoveryCode}>
                      <TextInput
                        autoComplete="off"
                        autoCapitalize="characters"
                        spellCheck={false}
                        placeholder="ABCDE-12345"
                        className="text-center font-mono text-[16px] font-bold tracking-[0.15em]"
                        value={recovery}
                        onChange={(e) => setRecovery(e.target.value)}
                      />
                    </Field>
                  )}
                </div>
              )}
              <Err message={error} />
              <Button type="submit" variant="solid" className="w-full" busy={busy} disabled={!ready}>
                {what === 'both' && info.canResetMaster ? 'Set both' : wantMaster ? 'Set master password' : 'Set new password'}
              </Button>
              <p className="text-[11.5px] leading-snug text-neutral-500">
                Afterwards every admin session and trusted browser of yours is signed out, and the other super admins are told.
              </p>
            </form>
          </Card>
        )}
      </div>
    </div>
  )
}
