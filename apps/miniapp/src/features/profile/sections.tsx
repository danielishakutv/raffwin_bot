import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import * as api from '@/api'
import { errorMessage } from '@/api/errors'
import { Field, Input, Toggle } from '@/components/ui/Field'
import { Spinner } from '@/components/ui/Spinner'
import { toast } from '@/components/ui/toastStore'
import type { ContactPrefs, Profile } from '@/data/types'
import { formatPhoneDisplay } from '@/services/format'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'
import { validateFullName, validateUsername } from '@/services/validation'
import { useAppStore } from '@/store/useAppStore'
import { SaveButton } from './SectionCard'

/** Shared "saving -> saved" button state with the check mark held for 1.6s. */
function useSaveState() {
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const run = async (fn: () => Promise<void>) => {
    setSaving(true)
    try {
      await fn()
      setSaved(true)
      sound.play('chime')
      haptics.notify('success')
      toast.success('Saved')
      window.setTimeout(() => setSaved(false), 1600)
    } catch (error) {
      toast.error(errorMessage(error))
      sound.play('error')
      haptics.notify('error')
    } finally {
      setSaving(false)
    }
  }
  return { saving, saved, run }
}

/* ----------------------------------------------------------------------------
 * Personal info: name and username. The phone and the email are sign-in
 * details with their own code flow, on the Security page (spec 1.6: the
 * profile form never sends them).
 * -------------------------------------------------------------------------- */
export function PersonalInfoSection({ profile }: { profile: Profile }) {
  const updateProfile = useAppStore((s) => s.updateProfile)
  const [form, setForm] = useState({ fullName: profile.fullName, username: profile.username })
  const [availability, setAvailability] = useState<'idle' | 'checking' | 'available' | 'taken'>('idle')
  const { saving, saved, run } = useSaveState()

  const errors = {
    fullName: validateFullName(form.fullName),
    username: validateUsername(form.username),
  }
  const usernameChanged = form.username !== profile.username
  const usernameError = errors.username

  useEffect(() => {
    if (!usernameChanged || usernameError) {
      setAvailability('idle')
      return
    }
    setAvailability('checking')
    let cancelled = false
    const id = window.setTimeout(() => {
      api.checkUsername(form.username).then(
        (r) => {
          if (!cancelled) setAvailability(r.available ? 'available' : 'taken')
        },
        (error: unknown) => {
          if (!cancelled) setAvailability('idle')
          toast.error(errorMessage(error))
        },
      )
    }, 400)
    return () => {
      cancelled = true
      window.clearTimeout(id)
    }
  }, [form.username, usernameChanged, usernameError])

  const dirty = form.fullName !== profile.fullName || usernameChanged
  const valid = !Object.values(errors).some(Boolean) && (!usernameChanged || availability === 'available')

  return (
    <div className="flex flex-col gap-4">
      <Field label="Full name" htmlFor="pi-name" error={errors.fullName}>
        <Input id="pi-name" autoComplete="name" value={form.fullName} onChange={(e) => setForm((f) => ({ ...f, fullName: e.target.value }))} invalid={!!errors.fullName} />
      </Field>
      <Field
        label="Username"
        htmlFor="pi-username"
        hint="This is how winners are announced."
        error={errors.username ?? (availability === 'taken' ? 'That username is taken.' : null)}
        success={availability === 'available' ? <><Check size={14} strokeWidth={3} /> Available</> : null}
      >
        <Input
          id="pi-username"
          leading="@"
          autoCapitalize="none"
          autoComplete="off"
          value={form.username}
          onChange={(e) => setForm((f) => ({ ...f, username: e.target.value.toLowerCase().replace(/\s/g, '') }))}
          invalid={!!errors.username || availability === 'taken'}
          suffix={availability === 'checking' ? <Spinner className="h-4 w-4 text-mist" /> : null}
        />
      </Field>
      <p className="text-[13px] text-haze">
        Your phone number and email are under{' '}
        <Link to="/profile/security" className="font-semibold text-mist underline underline-offset-4">
          Sign-in and security
        </Link>
        , where each is confirmed with a code.
      </p>
      <SaveButton
        saving={saving}
        saved={saved}
        disabled={!dirty || !valid}
        onClick={() => void run(() => updateProfile({ fullName: form.fullName, username: form.username }))}
      />
    </div>
  )
}

/* ----------------------------------------------------------------------------
 * Messages: what may reach the player outside the app, and the reminders.
 * Results, prizes and payments always reach them (the inbox, plus a verified
 * email or phone for the important ones); these switches cover the rest.
 * The old Telegram switch is not shown: its stored value is sent back
 * unchanged, because the API still takes the three fields together.
 * -------------------------------------------------------------------------- */
export function MessagesSection({ profile }: { profile: Profile }) {
  const updateContactPrefs = useAppStore((s) => s.updateContactPrefs)
  const setReminders = useAppStore((s) => s.setReminders)
  // Both automations switched off for everyone: say so; the player's switch still records their choice
  const pausedForAll = useAppStore((s) => !s.features.reminders && !s.features.comeback_offer)
  const [busy, setBusy] = useState<keyof ContactPrefs | 'reminders' | null>(null)
  const prefs = profile.contactPrefs
  // An API from before this setting existed sends nothing: reminders were on
  const remindersOn = profile.remindersOn !== false

  const save = async (key: keyof ContactPrefs | 'reminders', task: () => Promise<void>, done: string) => {
    setBusy(key)
    try {
      await task()
      toast.success(done)
    } catch (error) {
      toast.error(errorMessage(error))
      sound.play('error')
      haptics.notify('error')
    } finally {
      setBusy(null)
    }
  }
  const setPref = (key: keyof ContactPrefs, on: boolean, done: string) => void save(key, () => updateContactPrefs({ ...prefs, [key]: on }), done)

  return (
    <div className="flex flex-col divide-y divide-white/8">
      <Toggle
        checked={profile.emailVerified && prefs.email}
        disabled={!profile.emailVerified || busy === 'email'}
        onChange={(on) => setPref('email', on, on ? 'News by email is on' : 'News by email is off. Results, prizes and payments still reach you.')}
        label="News and offers by email"
        description={
          profile.emailVerified && profile.email ? (
            <>New raffles, reminders and offers, sent to {profile.email}. Every one has a link to stop them.</>
          ) : (
            // Plain text: the switch is itself a button, and a link inside a button is unreachable by keyboard
            'Add an email under Sign-in and security first.'
          )
        }
      />
      <Toggle
        checked={prefs.whatsapp}
        disabled={busy === 'whatsapp'}
        onChange={(on) => setPref('whatsapp', on, on ? 'WhatsApp updates are on' : 'WhatsApp updates are off')}
        label="WhatsApp"
        description={profile.phone ? `Delivery updates on ${formatPhoneDisplay(profile.phone)}` : 'Delivery updates, once your phone number is added'}
      />
      <Toggle
        checked={remindersOn}
        disabled={busy === 'reminders'}
        onChange={(on) => void save('reminders', () => setReminders(on), on ? 'Reminders are on' : 'Reminders are off. Results, prizes and announcements still reach you.')}
        label="Reminders"
        description={
          <>
            A short nudge when you have been away for a while, and come-back offers. Draw results, prizes and announcements always reach you.
            {pausedForAll && ' Paused for everyone at the moment.'}
          </>
        }
      />
    </div>
  )
}
