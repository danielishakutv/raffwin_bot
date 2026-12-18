import { motion } from 'framer-motion'
import { Check, MapPin, Phone } from 'lucide-react'
import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { errorMessage, isApiError } from '@/api/errors'
import { fadeUp, staggerContainer } from '@/components/motion'
import { BouncyButton } from '@/components/ui/BouncyButton'
import { Field, Input, Select } from '@/components/ui/Field'
import { PageHeader } from '@/components/ui/PageHeader'
import { toast } from '@/components/ui/toastStore'
import { NIGERIAN_STATES } from '@/data/states'
import { PhoneSheet } from '@/features/phone/PhoneShare'
import { usePhoneRequirementMet } from '@/features/profile/contactRule'
import { formatPhoneDisplay } from '@/services/format'
import { haptics } from '@/services/haptics'
import { sound } from '@/services/sound'
import { validateFullName, validateRequired } from '@/services/validation'
import { useAppStore } from '@/store/useAppStore'

/**
 * KYC: the only place personal details are asked for, and only what is
 * needed to deliver a prize: the name to hand it to, a phone the courier can
 * call, and the nearest motor park in the player's city. Never a house
 * address.
 *
 * The phone is the verified one on the account (docs/WEB-APP-SPEC.md 1.6 and
 * 8.1.14): this page never takes a typed number. Without one, "Add my phone
 * number" opens the add-and-verify sheet in place; a PHONE_REQUIRED answer
 * from the server does the same and saves the form again once the number is
 * on the account. While phone codes are not available a verified email
 * stands in, as the server allows.
 */
export function KycPage() {
  const navigate = useNavigate()
  const profile = useAppStore((s) => s.profile)
  const saveKyc = useAppStore((s) => s.saveKyc)
  const phoneMet = usePhoneRequirementMet()

  const [form, setForm] = useState({
    fullName: profile?.fullName ?? '',
    state: profile?.delivery?.state ?? '',
    city: profile?.delivery?.city ?? '',
    motorPark: profile?.delivery?.motorPark ?? '',
  })
  const [touched, setTouched] = useState(false)
  const [saving, setSaving] = useState(false)
  const [serverError, setServerError] = useState<string | null>(null)
  const [phoneOpen, setPhoneOpen] = useState(false)
  // Set when Save was pressed (or refused) for want of a phone: saving it then finishes the save
  const saveAfterPhone = useRef(false)
  // The sheet reported a verified contact; closing it then may finish the save
  const contactSaved = useRef(false)

  const errors = {
    fullName: validateFullName(form.fullName),
    phone: phoneMet ? null : 'Add and verify your phone number first, so the courier can call you',
    state: validateRequired(form.state, 'your state'),
    city: form.city.trim().length >= 2 ? null : 'Enter your city or town',
    motorPark: form.motorPark.trim().length >= 3 ? null : 'Enter the motor park nearest to you',
  }
  const formValid = !errors.fullName && !errors.state && !errors.city && !errors.motorPark
  const set = (key: keyof typeof form) => (value: string) => {
    setServerError(null)
    setForm((f) => ({ ...f, [key]: value }))
  }

  const askPhone = () => {
    saveAfterPhone.current = false
    contactSaved.current = false
    setPhoneOpen(true)
  }

  /** afterSheet: a contact was just verified in the sheet; the server, not this page's guess, decides */
  const submit = async (afterSheet = false) => {
    setTouched(true)
    if (!formValid) {
      sound.play('error')
      haptics.notify('error')
      return
    }
    if (!phoneMet && !afterSheet) {
      // Everything else is filled in: get the number, then save without another press
      saveAfterPhone.current = true
      contactSaved.current = false
      setPhoneOpen(true)
      return
    }
    setSaving(true)
    setServerError(null)
    try {
      await saveKyc({ fullName: form.fullName, state: form.state, city: form.city, motorPark: form.motorPark })
      sound.play('chime')
      haptics.notify('success')
      toast.success('Delivery details saved')
      navigate('/profile', { replace: true })
    } catch (error) {
      if (isApiError(error, 'PHONE_REQUIRED') && !afterSheet) {
        // Nothing was saved: the server wants a verified phone first (the number may have been removed elsewhere)
        saveAfterPhone.current = true
        contactSaved.current = false
        setPhoneOpen(true)
      } else {
        setServerError(errorMessage(error))
        sound.play('error')
        haptics.notify('error')
      }
    } finally {
      setSaving(false)
    }
  }

  const verifiedPhone = profile?.phoneVerified && profile.phone ? formatPhoneDisplay(profile.phone) : null
  const standIn = !verifiedPhone && phoneMet && profile?.email ? profile.email : null

  return (
    <motion.div variants={staggerContainer} initial="hidden" animate="show" className="flex flex-col gap-4 pb-10">
      <PageHeader title="Prize delivery" subtitle="Needed only when you win a physical prize" back="/profile" />

      <motion.div variants={fadeUp} className="surface flex gap-3 rounded-card p-4 text-[13px] text-mist">
        <MapPin size={18} className="mt-0.5 shrink-0 text-sun" />
        <p>
          For your safety we never deliver to a home address. Prizes go to the motor park nearest to you, and the courier calls you
          when it arrives. Bring the phone on this page to collect.
        </p>
      </motion.div>

      <motion.form
        variants={fadeUp}
        className="flex flex-col gap-5"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <Field label="Full name" htmlFor="kyc-name" hint="As on the ID you will show at the park" error={touched ? errors.fullName : null}>
          <Input id="kyc-name" autoComplete="name" value={form.fullName} onChange={(e) => set('fullName')(e.target.value)} invalid={touched && !!errors.fullName} />
        </Field>

        <Field
          label="Phone number"
          htmlFor="kyc-phone"
          error={touched ? errors.phone : null}
          success={
            verifiedPhone ? (
              <>
                <Check size={14} strokeWidth={3} /> Verified. To change it, use Sign-in and security.
              </>
            ) : standIn ? (
              <>
                <Check size={14} strokeWidth={3} /> Phone codes are not available right now, so your verified email {standIn} is used for now.
              </>
            ) : null
          }
        >
          {verifiedPhone ? (
            <p id="kyc-phone" className="nums rounded-field surface-2 flex h-12 items-center px-4 text-[15px] font-bold">
              {verifiedPhone}
            </p>
          ) : (
            <BouncyButton id="kyc-phone" type="button" variant={standIn ? 'secondary' : 'sun'} block icon={<Phone size={16} />} onClick={askPhone}>
              Add my phone number
            </BouncyButton>
          )}
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <Field label="State" htmlFor="kyc-state" error={touched ? errors.state : null}>
            <Select id="kyc-state" placeholder="Select state" options={NIGERIAN_STATES} value={form.state} onChange={(e) => set('state')(e.target.value)} />
          </Field>
          <Field label="City / town" htmlFor="kyc-city" error={touched ? errors.city : null}>
            <Input id="kyc-city" placeholder="Ikeja" value={form.city} onChange={(e) => set('city')(e.target.value)} invalid={touched && !!errors.city} />
          </Field>
        </div>

        <Field
          label="Nearest motor park"
          htmlFor="kyc-park"
          hint="The park where you can collect, e.g. Jibowu, Ojota, Utako or Mile 1"
          error={touched ? errors.motorPark : null}
        >
          <Input id="kyc-park" placeholder="Ojota Motor Park" value={form.motorPark} onChange={(e) => set('motorPark')(e.target.value)} invalid={touched && !!errors.motorPark} />
        </Field>

        {serverError && <p className="text-[13px] font-medium text-coral">{serverError}</p>}

        <BouncyButton type="submit" size="lg" block pulse={formValid && phoneMet} loading={saving} disabled={saving}>
          Save delivery details
        </BouncyButton>
      </motion.form>

      {/* A sibling of the form, never inside it, so the sheet is placed against the screen */}
      <PhoneSheet
        open={phoneOpen}
        onClose={() => {
          setPhoneOpen(false)
          // Save was pressed and the number is now on the account: finish what the player asked for.
          // This render's submit already sees the updated profile, so it does not ask again.
          const finish = saveAfterPhone.current && contactSaved.current
          saveAfterPhone.current = false
          contactSaved.current = false
          if (finish) void submit(true)
        }}
        reason="The courier calls this number when your prize reaches the motor park."
        continueLabel={saveAfterPhone.current ? 'Save my delivery details' : 'Done'}
        onSaved={(saved) => {
          contactSaved.current = true
          toast.success(saved.phoneVerified ? 'Phone number saved' : 'Email saved')
        }}
      />
    </motion.div>
  )
}
