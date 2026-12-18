/**
 * Setting up an authenticator app for the signed-in admin (spec 4.1, 5.5,
 * 8.4.4): the current password, then the QR (drawn here, never fetched) and
 * the same key as text, then the first code. Confirming answers the ten
 * recovery codes, shown once with copy and download.
 */
import { useRef, useState, type FormEvent } from 'react'
import type { AdminMe } from '@raffwin/shared/admin-types'
import type { TotpStart } from '@raffwin/shared/admin-web'
import { errorMessage } from '@/api/errors'
import { me as meApi } from '../api'
import { CodeInput, type CodeInputHandle } from '../CodeInput'
import { QrCode } from '../QrCode'
import { CopyButton, RecoveryCodes } from '../secrets'
import { Button, Err, Field, PasswordInput } from '../ui'

export function TotpSetup({ account, onDone, onCancel }: { account: string; onDone: (me: AdminMe) => void; onCancel?: () => void }) {
  const [password, setPassword] = useState('')
  const [enrol, setEnrol] = useState<TotpStart | null>(null)
  const [code, setCode] = useState('')
  const [codes, setCodes] = useState<{ list: string[]; me: AdminMe } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const codeBox = useRef<CodeInputHandle>(null)

  const start = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (!password.trim()) {
      setError('Enter your admin password.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      setEnrol(await meApi.totpStart(password.trim()))
      setPassword('')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const confirm = async (value: string) => {
    if (busy) return
    if (!/^\d{6}$/.test(value)) {
      setError('Enter the 6-digit code the app shows.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const r = await meApi.totpConfirm(value)
      setCodes({ list: r.recoveryCodes, me: r.me })
    } catch (err) {
      setError(errorMessage(err))
      // A wrong or stale code: let the same six digits be tried again after a change
      codeBox.current?.reset()
    } finally {
      setBusy(false)
    }
  }

  if (codes) return <RecoveryCodes codes={codes.list} account={account} onDone={() => onDone(codes.me)} />

  if (!enrol)
    return (
      <form className="grid gap-3" onSubmit={(e) => void start(e)} noValidate>
        <Field label="Your admin password" hint="Needed to set up an authenticator.">
          <PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Err message={error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="solid" busy={busy}>
            Continue
          </Button>
          {onCancel && (
            <Button variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      </form>
    )

  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault()
        void confirm(code)
      }}
      noValidate
    >
      <ol className="grid list-decimal gap-1 pl-5 text-[12.5px] leading-snug text-neutral-700">
        <li>Install an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password or similar).</li>
        <li>In the app, add an account and scan this code.</li>
        <li>Enter the 6-digit code the app shows.</li>
      </ol>
      <QrCode value={enrol.otpauthUri} label="QR code to add Raffle Win admin to your authenticator app" />
      <div>
        <p className="text-[11.5px] font-semibold text-neutral-600">Cannot scan? Type this key into the app:</p>
        <p className="mt-1 select-all break-all rounded-lg bg-neutral-100 px-3 py-2 font-mono text-[13.5px] font-bold tracking-wider">{enrol.secret}</p>
        <CopyButton value={enrol.secret} label="Copy key" className="mt-2" />
      </div>
      <Field label="Code from the app">
        <CodeInput ref={codeBox} label="6-digit code from the authenticator app" autoFocus value={code} onChange={setCode} onComplete={(d) => void confirm(d)} busy={busy} />
      </Field>
      <Err message={error} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="solid" busy={busy} disabled={code.length !== 6}>
          Turn on
        </Button>
        {onCancel && (
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
      <p className="text-[11.5px] leading-snug text-neutral-500">This set-up expires after 15 minutes; start again if it does.</p>
    </form>
  )
}
