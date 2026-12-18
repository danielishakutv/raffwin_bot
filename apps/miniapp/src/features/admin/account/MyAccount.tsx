/**
 * Settings > My account (spec 5.5, 8.4.2, 8.4.4): the signed-in admin's own
 * email (asked for while there is none: it gets sign-in codes and reset
 * links), the authenticator app, the password and the trusted browsers.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { BadgeCheck, Mail, ShieldCheck } from 'lucide-react'
import type { AdminMe } from '@raffwin/shared/admin-types'
import type { AdminEmailChallenge } from '@raffwin/shared/admin-web'
import { ApiError, errorMessage } from '@/api/errors'
import { useNow } from '@/hooks/useNow'
import { me as meApi } from '../api'
import { adminCall, setMe } from '../adminSession'
import { CodeInput, type CodeInputHandle } from '../CodeInput'
import { useAction } from '../hooks'
import { Badge, Button, Card, Err, Field, Notice, PasswordInput, TextInput } from '../ui'
import { MyDevices } from '../tabs/TeamSecurity'
import { TotpSetup } from './TotpSetup'

export function MyAccount({ me }: { me: AdminMe }) {
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <div className="grid content-start gap-4">
        <MyEmail me={me} />
        <MyAuthenticator me={me} />
      </div>
      <div className="grid content-start gap-4">
        <MyPassword />
        <MyDevices />
      </div>
    </div>
  )
}

/* Own email --------------------------------------------------------------------------- */

function MyEmail({ me }: { me: AdminMe }) {
  const [open, setOpen] = useState(me.email === null)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [challenge, setChallenge] = useState<AdminEmailChallenge | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fields, setFields] = useState<Record<string, string>>({})
  const [done, setDone] = useState<string | null>(null)
  const codeBox = useRef<CodeInputHandle>(null)
  const now = useNow(1000)

  useEffect(() => {
    if (challenge) {
      setCode('')
      codeBox.current?.reset()
      codeBox.current?.focus()
    }
  }, [challenge])

  const start = async (e?: FormEvent) => {
    e?.preventDefault()
    if (busy) return
    if (!email.trim() || !password.trim()) {
      setError('Enter the email and your admin password.')
      return
    }
    setBusy(true)
    setError(null)
    setFields({})
    try {
      setChallenge(await meApi.emailStart(email.trim(), password))
    } catch (err) {
      setError(errorMessage(err))
      if (err instanceof ApiError && err.fields) setFields(err.fields)
    } finally {
      setBusy(false)
    }
  }

  const verify = async (value: string) => {
    if (!challenge || busy) return
    setBusy(true)
    setError(null)
    try {
      const fresh = await meApi.emailVerify(challenge.challengeId, value)
      setMe(fresh)
      setDone(`Your email is now ${fresh.email ?? email.trim()}. Sign-in codes and reset links go there.`)
      setChallenge(null)
      setEmail('')
      setPassword('')
      setOpen(false)
    } catch (err) {
      setError(errorMessage(err))
      codeBox.current?.reset()
    } finally {
      setBusy(false)
    }
  }

  const resendIn = challenge ? Math.max(0, Math.ceil((challenge.resendAt - now) / 1000)) : 0

  return (
    <Card
      title="My email"
      subtitle="Your sign-in codes and password reset links come here."
      actions={
        me.email && !open ? (
          <Button size="sm" onClick={() => setOpen(true)}>
            Change
          </Button>
        ) : undefined
      }
    >
      {done && (
        <Notice tone="success" className="mb-3" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      {me.email ? (
        <p className="flex flex-wrap items-center gap-2 text-[14px] font-semibold [overflow-wrap:anywhere]">
          <Mail size={15} /> {me.email}
          {me.emailVerified ? (
            <Badge tone="outline">
              <BadgeCheck size={11} /> verified
            </Badge>
          ) : (
            <Badge tone="dashed">not verified yet</Badge>
          )}
        </p>
      ) : (
        <Notice className="mb-1">You have no email on your admin account yet. Add one: without it, a forgotten password cannot be reset by email.</Notice>
      )}
      {open && !challenge && (
        <form className="mt-3 grid gap-3" onSubmit={(e) => void start(e)} noValidate>
          <Field label={me.email ? 'New email' : 'Email'} error={fields.email}>
            <TextInput type="email" inputMode="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <Field label="Your admin password" error={fields.password}>
            <PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <Err message={error} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="solid" busy={busy}>
              Send a code
            </Button>
            {me.email && (
              <Button variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
            )}
          </div>
          {me.email && <p className="text-[11.5px] text-neutral-500">The old address gets a notice that it was changed.</p>}
        </form>
      )}
      {challenge && (
        <form
          className="mt-3 grid gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void verify(code)
          }}
          noValidate
        >
          <p className="text-[13px] text-neutral-700">
            We sent a 6-digit code to <b className="text-black">{challenge.sentTo}</b>. It works for 10 minutes.
          </p>
          {challenge.devCode && <Notice>Test build, email not set up: the code is {challenge.devCode}</Notice>}
          <Field label="Code">
            <CodeInput ref={codeBox} label="6-digit code from the email" value={code} onChange={setCode} onComplete={(d) => void verify(d)} busy={busy} />
          </Field>
          <Err message={error} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="solid" busy={busy} disabled={code.length !== 6}>
              Confirm
            </Button>
            <Button variant="ghost" disabled={resendIn > 0 || busy} onClick={() => void start()}>
              {resendIn > 0 ? `Send again in ${resendIn} s` : 'Send again'}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setChallenge(null)
                setError(null)
              }}
            >
              Use a different email
            </Button>
          </div>
        </form>
      )}
    </Card>
  )
}

/* Authenticator ------------------------------------------------------------------------- */

function MyAuthenticator({ me }: { me: AdminMe }) {
  const [setting, setSetting] = useState(false)
  const [turningOff, setTurningOff] = useState(false)
  const [form, setForm] = useState({ password: '', code: '' })
  const [done, setDone] = useState<string | null>(null)
  const action = useAction()

  return (
    <Card title="Authenticator app" subtitle="The strongest second step: a 6-digit code from an app on your phone at every full sign-in.">
      {done && (
        <Notice tone="success" className="mb-3" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      {me.totpEnrolled ? (
        <>
          <p className="flex items-center gap-2 text-[14px] font-semibold">
            <ShieldCheck size={16} /> On
          </p>
          {!turningOff ? (
            <Button size="sm" variant="danger" className="mt-3" onClick={() => setTurningOff(true)}>
              Turn off
            </Button>
          ) : (
            <form
              className="mt-3 grid gap-3"
              onSubmit={(e) => {
                e.preventDefault()
                void action.run(() => meApi.totpDisable(form.password.trim(), form.code)).then((fresh) => {
                  if (!fresh) return
                  setMe(fresh)
                  setTurningOff(false)
                  setForm({ password: '', code: '' })
                  setDone('The authenticator is off, and its recovery codes no longer work.')
                })
              }}
              noValidate
            >
              <Notice>Without it, sign-in falls back to a code by email. Your other sessions end.</Notice>
              <Field label="Your admin password">
                <PasswordInput autoComplete="current-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
              </Field>
              <Field label="A current code from the app">
                <TextInput inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.replace(/\D/g, '').slice(0, 6) })} />
              </Field>
              <Err message={action.error} />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" variant="danger" busy={action.busy} disabled={!form.password.trim() || form.code.length !== 6}>
                  Turn off the authenticator
                </Button>
                <Button variant="ghost" onClick={() => setTurningOff(false)}>
                  Keep it on
                </Button>
              </div>
            </form>
          )}
        </>
      ) : setting ? (
        <TotpSetup
          account={me.name}
          onDone={(fresh) => {
            setMe(fresh)
            setSetting(false)
            setDone('The authenticator is on. Full sign-ins now ask for its code.')
          }}
          onCancel={() => setSetting(false)}
        />
      ) : (
        <>
          <p className="text-[13px] text-neutral-700">Not set up. Sign-in uses a code by email until you do.</p>
          <Button variant="solid" className="mt-3" onClick={() => setSetting(true)}>
            Set up an authenticator
          </Button>
        </>
      )}
    </Card>
  )
}

/* Password ------------------------------------------------------------------------------- */

function MyPassword() {
  const action = useAction()
  const [form, setForm] = useState({ current: '', next: '', again: '' })
  const [done, setDone] = useState(false)
  const mismatch = form.again !== '' && form.next !== form.again
  return (
    <Card title="My password" subtitle="At least 12 characters. Your other admin sessions end when you change it." className="h-max">
      <Err message={action.error} />
      {done && (
        <Notice tone="success" className="mb-3" onClose={() => setDone(false)}>
          Password changed.
        </Notice>
      )}
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (!form.current || form.next.length < 12 || form.next !== form.again) return
          void action.run(() => adminCall('POST', '/me/password', { current: form.current, next: form.next })).then((r) => {
            if (r) {
              setDone(true)
              setForm({ current: '', next: '', again: '' })
            }
          })
        }}
        noValidate
      >
        {(
          [
            ['current', 'Current password'],
            ['next', 'New password'],
            ['again', 'New password again'],
          ] as ['current' | 'next' | 'again', string][]
        ).map(([k, label]) => (
          <Field key={k} label={label} error={k === 'again' && mismatch ? 'The two new passwords differ.' : null} aside={k === 'next' && form.next ? `${form.next.length}/12+` : undefined}>
            <PasswordInput autoComplete={k === 'current' ? 'current-password' : 'new-password'} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
          </Field>
        ))}
        <Button type="submit" variant="solid" className="mt-1 justify-self-start" busy={action.busy} disabled={!form.current || form.next.length < 12 || mismatch || form.next !== form.again}>
          Change my password
        </Button>
      </form>
    </Card>
  )
}
