/**
 * Forgotten password: opened from the bot's one-time "Reset password" button.
 * The admin sets a new admin password; a super admin may also set a new master
 * password. Afterwards every admin session and trusted device of theirs is
 * signed out, so they sign in again through the bot with the new password(s).
 */
import { useEffect, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { KeyRound } from 'lucide-react'
import type { AdminResetInfo } from '@raffwin/shared/admin-types'
import { ApiError, errorMessage } from '@/api/errors'
import { checkReset, completeReset, hasPendingReset } from './adminSession'
import { Badge, Button, Card, Err, Field, Notice, PasswordInput, Segmented } from './ui'

type What = 'password' | 'master' | 'both'
const MIN = 12

export function AdminReset() {
  const navigate = useNavigate()
  const [info, setInfo] = useState<AdminResetInfo | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [what, setWhat] = useState<What>('password')
  const [password, setPassword] = useState('')
  const [password2, setPassword2] = useState('')
  const [master, setMaster] = useState('')
  const [master2, setMaster2] = useState('')
  const [fields, setFields] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ passwordChanged: boolean; masterChanged: boolean } | null>(null)

  useEffect(() => {
    if (!hasPendingReset()) {
      setLoadError('Open the "Reset password" button from the bot again.')
      return
    }
    checkReset().then(setInfo, (e: unknown) => setLoadError(errorMessage(e)))
  }, [])

  const wantPassword = what !== 'master'
  const wantMaster = !!info?.canResetMaster && what !== 'password'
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
  const complete = (!wantPassword || password2.trim() === password.trim()) && (!wantMaster || master2.trim() === master.trim())
  const ready = Object.keys(problems).length === 0 && complete

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!ready || busy) return
    setBusy(true)
    setError(null)
    setFields({})
    try {
      setDone(await completeReset({ ...(wantPassword ? { password } : {}), ...(wantMaster ? { master } : {}) }))
    } catch (err) {
      setError(errorMessage(err))
      if (err instanceof ApiError && err.fields) setFields(err.fields)
    } finally {
      setBusy(false)
    }
  }

  const env = info ? (info.live ? 'LIVE' : 'TEST') : null
  return (
    <div className="fixed inset-0 z-40 overflow-y-auto bg-neutral-50 font-body text-black antialiased">
      <div className="mx-auto flex min-h-full max-w-md flex-col justify-center gap-4 p-4">
        <div className="flex items-center gap-3">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-black text-white">
            <KeyRound size={20} />
          </span>
          <div>
            <h1 className="text-[20px] font-extrabold leading-tight tracking-tight">Reset password</h1>
            <p className="text-[12.5px] text-neutral-600">Admin, through your Telegram account</p>
          </div>
        </div>

        {loadError ? (
          <Card>
            <Err message={loadError} />
            <Button className="mt-3 w-full" onClick={() => navigate('/', { replace: true })}>
              Back to the app
            </Button>
          </Card>
        ) : !info ? (
          <Card>
            <p className="text-[13px] text-neutral-600">Checking the link...</p>
          </Card>
        ) : done ? (
          <Card title="Done">
            <Notice tone="success">
              {done.passwordChanged && done.masterChanged
                ? `Your admin password and the ${env} master password are changed.`
                : done.masterChanged
                  ? `The ${env} master password is changed.`
                  : 'Your admin password is changed.'}
            </Notice>
            <ul className="mt-3 grid gap-1.5 text-[13px] leading-snug text-neutral-700">
              <li>• Every admin session and trusted device of yours was signed out. Sign in again through the bot.</li>
              {info.username && (
                <li>
                  • Your admin username is <b className="font-semibold text-black">{info.username}</b>.
                </li>
              )}
              {done.masterChanged && <li>• The other admins were told the master password changed. Give them the new one yourself, privately.</li>}
            </ul>
            <Button variant="solid" className="mt-4 w-full" onClick={() => navigate('/', { replace: true })}>
              Back to the app
            </Button>
          </Card>
        ) : (
          <Card
            title={
              <span className="flex flex-wrap items-center gap-2">
                {info.name} <Badge tone={info.live ? 'solid' : 'outline'}>{env}</Badge>
              </span>
            }
            subtitle={`This link works once, within ${info.expiresInMinutes} minutes of the bot sending it.`}
          >
            <form className="grid gap-3.5" onSubmit={(e) => void submit(e)}>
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
                    label={`New ${env} master password`}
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
              <Err message={error} />
              <Button type="submit" variant="solid" className="w-full" busy={busy} disabled={!ready}>
                {what === 'both' && info.canResetMaster ? 'Set both' : wantMaster ? 'Set master password' : 'Set new password'}
              </Button>
              <p className="text-[11.5px] leading-snug text-neutral-500">
                Afterwards every admin session and trusted device of yours is signed out, and the other super admins are told.
              </p>
            </form>
          </Card>
        )}
      </div>
    </div>
  )
}
