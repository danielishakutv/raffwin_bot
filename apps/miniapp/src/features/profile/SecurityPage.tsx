import { motion } from 'framer-motion'
import { BadgeCheck, KeyRound, LogOut, Mail, MonitorSmartphone, Phone, RefreshCw, ShieldAlert } from 'lucide-react'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { AccountSession } from '@raffwin/shared'
import { changePassword, listSessions, revokeSession } from '@/api/account'
import { errorMessage } from '@/api/errors'
import { popIn, staggerContainer } from '@/components/motion'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Chip } from '@/components/ui/Chip'
import { PageHeader } from '@/components/ui/PageHeader'
import { Sheet } from '@/components/ui/Sheet'
import { toast } from '@/components/ui/toastStore'
import { useBusy } from '@/features/auth/form'
import { NO_PROBLEM, readProblem, type Problem } from '@/features/auth/problems'
import { FormNotice, PasswordField, type ContactKind } from '@/features/auth/ui'
import { ContactSheet } from '@/features/phone/PhoneShare'
import { formatDate, formatPhoneDisplay, formatRelative } from '@/services/format'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'
import { useAppStore } from '@/store/useAppStore'

/**
 * /profile/security (docs/WEB-APP-SPEC.md 5.4 and 1.4): the phone and the
 * email the player signs in with, each with its verified tick and an add or
 * change flow (new value and current password, then a code: the shared
 * ContactSheet); changing the password (every other device is signed out by
 * the server); and the signed-in devices, each with "Sign out", plus "Sign out
 * everywhere".
 */
export function SecurityPage() {
  const profile = useAppStore((s) => s.profile)
  const [contactSheet, setContactSheet] = useState<ContactKind | null>(null)
  // Bumped after a password change: the server has just signed the other devices out
  const [sessionsVersion, setSessionsVersion] = useState(0)

  if (!profile) return null

  return (
    <motion.div variants={staggerContainer} initial="hidden" animate="show" className="flex flex-col gap-4 pb-8">
      <PageHeader title="Sign-in and security" subtitle="How you sign in, and where you are signed in" back="/profile" />

      <motion.section variants={popIn} className="surface rounded-card p-4" aria-labelledby="sec-contacts">
        <h2 id="sec-contacts" className="text-[15px] font-bold">
          Phone and email
        </h2>
        <p className="mt-0.5 text-[13px] text-haze">You can sign in with either. Each is confirmed with a code before it is saved.</p>
        <div className="mt-3 flex flex-col divide-y divide-white/8">
          <ContactRow
            icon={<Phone size={18} />}
            label="Phone number"
            value={profile.phoneVerified && profile.phone ? formatPhoneDisplay(profile.phone) : null}
            verified={profile.phoneVerified}
            empty="Not added. We call this number if you win."
            onEdit={() => setContactSheet('phone')}
          />
          <ContactRow
            icon={<Mail size={18} />}
            label="Email"
            value={profile.emailVerified ? profile.email : null}
            verified={profile.emailVerified}
            empty="Not added. Receipts and results can come by email."
            onEdit={() => setContactSheet('email')}
          />
        </div>
      </motion.section>

      <motion.div variants={popIn}>
        <PasswordSection identifier={profile.phone ?? profile.email ?? undefined} onChanged={() => setSessionsVersion((v) => v + 1)} />
      </motion.div>

      <DevicesSection version={sessionsVersion} />

      {/* Siblings of the page, never inside a card, so the sheet is placed against the screen */}
      <ContactSheet
        kind={contactSheet ?? 'phone'}
        open={contactSheet !== null}
        onClose={() => setContactSheet(null)}
        onSaved={(saved) => toast.success(saved.phoneVerified && contactSheet === 'phone' ? 'Phone number saved' : 'Saved')}
      />
    </motion.div>
  )
}

function ContactRow({ icon, label, value, verified, empty, onEdit }: { icon: ReactNode; label: string; value: string | null; verified: boolean; empty: string; onEdit: () => void }) {
  return (
    <div className="flex items-center gap-3 py-3">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/8 text-mist">{icon}</span>
      <div className="min-w-0 flex-1">
        {/* The badge sits by the label, so the value has the whole line: at phone width a truncated
            value hid the very phone number or email the player signs in with */}
        <p className="flex items-center gap-1.5 text-[13px] font-semibold text-mist">
          {label}
          {value && verified && (
            <span className="inline-flex shrink-0 items-center gap-0.5 text-[12px] font-bold text-mint">
              <BadgeCheck size={15} aria-hidden /> Verified
            </span>
          )}
        </p>
        {value ? (
          <p className="nums text-[15px] font-bold [overflow-wrap:anywhere]">{value}</p>
        ) : (
          <p className="text-[13px] text-haze">{empty}</p>
        )}
      </div>
      <BouncyButton size="sm" variant={value ? 'secondary' : 'sun'} sfx="click" onClick={onEdit} className="shrink-0" aria-label={`${value ? 'Change' : 'Add'} ${label.toLowerCase()}`}>
        {value ? 'Change' : 'Add'}
      </BouncyButton>
    </div>
  )
}

/* Password ------------------------------------------------------------------------ */

function PasswordSection({ identifier, onChanged }: { identifier?: string; onChanged: () => void }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [touched, setTouched] = useState(false)
  const [problem, setProblem] = useState<Problem>(NO_PROBLEM)
  const { busy, run } = useBusy()

  const local = {
    current: current ? null : 'Enter your current password',
    next: !next ? 'Choose a new password' : next === current ? 'Choose a password different from the current one' : null,
  }
  const fieldError = (name: 'current' | 'next') => problem.fields[name] ?? (touched ? local[name] : null)

  const submit = () =>
    run(async () => {
      setTouched(true)
      if (local.current || local.next) return
      setProblem(NO_PROBLEM)
      try {
        await changePassword({ current, next })
        setCurrent('')
        setNext('')
        setTouched(false)
        sound.play('chime')
        haptics.notify('success')
        toast.success('Password changed. Your other devices are signed out.')
        onChanged()
      } catch (error) {
        sound.play('error')
        haptics.notify('error')
        const p = readProblem(error, ['current', 'next'])
        // A wrong current password comes back as INVALID_INPUT with fields.current (readProblem places it);
        // a LOGIN_FAILED refusal, should the server ever send one, belongs under the same field
        if (p.code === 'LOGIN_FAILED' && p.message) {
          setProblem({ ...p, fields: { ...p.fields, current: p.message }, message: null })
          setCurrent('')
          return
        }
        if (p.fields.current) setCurrent('')
        setProblem(p)
      }
    })

  return (
    <section className="surface rounded-card p-4" aria-labelledby="sec-password">
      <h2 id="sec-password" className="flex items-center gap-2 text-[15px] font-bold">
        <KeyRound size={18} className="text-mist" aria-hidden /> Change password
      </h2>
      <form
        className="mt-3 flex flex-col gap-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {/* For password managers: which account this password belongs to */}
        {identifier && <input type="text" name="username" autoComplete="username" value={identifier} readOnly hidden />}
        <PasswordField id="sec-current" label="Current password" value={current} onChange={setCurrent} autoComplete="current-password" error={fieldError('current')} />
        <PasswordField id="sec-next" label="New password" value={next} onChange={setNext} autoComplete="new-password" strength identifier={identifier} error={fieldError('next')} />
        {problem.message && <FormNotice>{problem.message}</FormNotice>}
        <BouncyButton type="submit" block loading={busy} disabled={busy}>
          Change password
        </BouncyButton>
        <p className="text-[12.5px] text-haze">Changing it signs out every other device. This one stays signed in.</p>
      </form>
    </section>
  )
}

/* Signed-in devices --------------------------------------------------------------- */

type Devices = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; sessions: AccountSession[] }

function DevicesSection({ version }: { version: number }) {
  const signOut = useAppStore((s) => s.signOut)
  const [devices, setDevices] = useState<Devices>({ state: 'loading' })
  const [revoking, setRevoking] = useState<string | null>(null)
  const [confirmAll, setConfirmAll] = useState(false)
  const [leavingAll, setLeavingAll] = useState(false)
  const [allProblem, setAllProblem] = useState<string | null>(null)

  const load = useCallback(async () => {
    setDevices((d) => (d.state === 'ready' ? d : { state: 'loading' }))
    try {
      const sessions = await listSessions()
      // This device first, then the most recently used
      sessions.sort((a, b) => Number(b.current) - Number(a.current) || Date.parse(b.lastUsedAt ?? b.createdAt) - Date.parse(a.lastUsedAt ?? a.createdAt))
      setDevices({ state: 'ready', sessions })
    } catch (error) {
      console.warn('[security] could not load the signed-in devices', error)
      setDevices({ state: 'error', message: errorMessage(error, 'Could not load your devices. Check your connection and try again.') })
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, version])

  const revoke = async (session: AccountSession) => {
    setRevoking(session.id)
    try {
      await revokeSession(session.id)
      setDevices((d) => (d.state === 'ready' ? { state: 'ready', sessions: d.sessions.filter((s) => s.id !== session.id) } : d))
      haptics.notify('success')
      toast.success(`${session.deviceLabel ?? 'That device'} is signed out.`)
    } catch (error) {
      console.warn('[security] could not sign a device out', error)
      toast.error(errorMessage(error, 'Could not sign that device out. Try again.'))
    } finally {
      setRevoking(null)
    }
  }

  /** Every other device first, then this one; this device is left only once the others are gone */
  const signOutEverywhere = async () => {
    setLeavingAll(true)
    setAllProblem(null)
    try {
      const others = devices.state === 'ready' ? devices.sessions.filter((s) => !s.current) : (await listSessions()).filter((s) => !s.current)
      const results = await Promise.allSettled(others.map((s) => revokeSession(s.id)))
      const failed = results.filter((r) => r.status === 'rejected')
      if (failed.length > 0) {
        console.warn('[security] some devices could not be signed out', failed)
        setAllProblem(`${failed.length} ${failed.length === 1 ? 'device' : 'devices'} could not be signed out. Check your connection and try again; this device stays signed in until they are.`)
        await load()
        return
      }
      setConfirmAll(false)
      await signOut()
      toast.info('You are signed out on every device.')
    } catch (error) {
      console.warn('[security] sign out everywhere failed', error)
      setAllProblem(errorMessage(error, 'Could not sign out everywhere. Check your connection and try again.'))
    } finally {
      setLeavingAll(false)
    }
  }

  return (
    <>
      <motion.section variants={popIn} className="surface rounded-card p-4" aria-labelledby="sec-devices">
        <h2 id="sec-devices" className="flex items-center gap-2 text-[15px] font-bold">
          <MonitorSmartphone size={18} className="text-mist" aria-hidden /> Signed-in devices
        </h2>
        <p className="mt-0.5 text-[13px] text-haze">If you see a device you do not know, sign it out and change your password.</p>
  
        {devices.state === 'loading' ? (
          <div className="mt-3 flex flex-col gap-2" role="status" aria-label="Loading devices">
            {[0, 1].map((i) => (
              <div key={i} className="h-14 animate-pulse rounded-2xl bg-white/5" />
            ))}
          </div>
        ) : devices.state === 'error' ? (
          <div className="mt-3 flex flex-col items-start gap-2">
            <p className="text-[13px] text-coral">{devices.message}</p>
            <BouncyButton size="sm" variant="secondary" icon={<RefreshCw size={14} />} onClick={() => void load()}>
              Try again
            </BouncyButton>
          </div>
        ) : (
          <ul className="mt-3 flex flex-col divide-y divide-white/8">
            {devices.sessions.map((s) => (
              <li key={s.id} className="flex items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2">
                    <span className="truncate text-[14.5px] font-bold">{s.deviceLabel ?? 'Unknown device'}</span>
                    {s.current && (
                      <Chip tone="mint" className="shrink-0 text-[11px]">
                        This device
                      </Chip>
                    )}
                  </p>
                  <p className="text-[12.5px] text-haze">
                    {s.lastUsedAt ? `Last used ${formatRelative(s.lastUsedAt)}` : 'Not used yet'} · signed in {formatDate(s.createdAt)}
                  </p>
                </div>
                {!s.current && (
                  <BouncyButton size="sm" variant="secondary" sfx="click" loading={revoking === s.id} disabled={revoking !== null} onClick={() => void revoke(s)} aria-label={`Sign out ${s.deviceLabel ?? 'this unknown device'}`}>
                    Sign out
                  </BouncyButton>
                )}
              </li>
            ))}
          </ul>
        )}
  
        <BouncyButton variant="danger" block sfx="click" className="mt-3" icon={<LogOut size={18} />} onClick={() => setConfirmAll(true)}>
          Sign out everywhere
        </BouncyButton>
      </motion.section>

      {/* A sibling of the card, not inside it, so the sheet is placed against the screen */}
      <Sheet open={confirmAll} onClose={() => !leavingAll && setConfirmAll(false)} title="Sign out everywhere?">
        <div className="flex flex-col gap-4 pt-2">
          <div className="flex items-start gap-3 rounded-card border border-sun/40 bg-sun/10 p-4 text-[14px] leading-5">
            <ShieldAlert size={20} className="mt-0.5 shrink-0 text-sun" aria-hidden />
            <p>
              Every device signed in to your account is signed out, <span className="font-bold">this one included</span>. You need your password to sign in again. Your Raffs,
              entries and history are not affected.
            </p>
          </div>
          {allProblem && <FormNotice>{allProblem}</FormNotice>}
          <div className="flex gap-3">
            <BouncyButton variant="secondary" size="lg" sfx="click" disabled={leavingAll} onClick={() => setConfirmAll(false)}>
              Cancel
            </BouncyButton>
            <BouncyButton variant="danger" size="lg" block loading={leavingAll} disabled={leavingAll} onClick={() => void signOutEverywhere()}>
              Sign out everywhere
            </BouncyButton>
          </div>
        </div>
      </Sheet>
    </>
  )
}
