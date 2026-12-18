import { useState } from 'react'
import { Sheet } from '@/components/ui/Sheet'
import type { Profile } from '@/data/types'
import type { ContactKind } from '@/features/auth/ui'
import { useAppStore } from '@/store/useAppStore'
import { ContactFlow } from './ContactFlow'

/*
 * The add-and-verify sheets (docs/WEB-APP-SPEC.md 5.4 and 8.1.14). Entering
 * a raffle, sending Raffs and KYC open PhoneSheet in place when the API
 * answers PHONE_REQUIRED, then retry what the player was doing from onSaved.
 * The security page opens ContactSheet for either kind.
 *
 * The old Telegram contact share and the bot-chat route are gone: the number
 * is typed, a code is texted to it, and typing the code back proves it.
 * (The old hook lives on as usePhoneShare.ts.retired, for reference only.)
 */

interface ContactSheetProps {
  open: boolean
  onClose: () => void
  /** Called once the contact is on the account (e.g. to retry an entry) */
  onSaved?: (profile: Profile) => void
  /** Why it is needed right now, in one sentence */
  reason?: string
  /** Label of the button after saving; it closes the sheet */
  continueLabel?: string
}

/** The phone-number flow in a bottom sheet. Render it as a sibling of other sheets, never inside one. */
export function PhoneSheet(props: ContactSheetProps) {
  return <ContactSheet {...props} kind="phone" />
}

/** Add or change the phone number or the email, in a bottom sheet. A sibling of other sheets, never inside one. */
export function ContactSheet({ open, onClose, onSaved, reason, continueLabel = 'Done', kind }: ContactSheetProps & { kind: ContactKind }) {
  const hasNow = useAppStore((s) => (kind === 'phone' ? !!s.profile?.phoneVerified : !!s.profile?.emailVerified))
  // "Add" or "Change" is decided when the sheet opens: once the code verifies, the profile has the contact,
  // and a live title would turn "Add your email" into "Change your email" above "Email saved"
  const [opened, setOpened] = useState({ open, kind, has: hasNow })
  if (opened.open !== open || opened.kind !== kind) setOpened({ open, kind, has: hasNow })
  const has = opened.open === open && opened.kind === kind ? opened.has : hasNow
  const title = kind === 'phone' ? (has ? 'Change your phone number' : 'Add your phone number') : has ? 'Change your email' : 'Add your email'
  return (
    <Sheet open={open} onClose={onClose} title={title} heightClass="max-h-[90dvh]">
      {/* Mounted only while open, so every opening starts fresh */}
      <div className="pt-2">
        <ContactFlow kind={kind} allowSwitch={kind === 'phone'} reason={reason} onSaved={onSaved} savedLabel={continueLabel} onSavedClick={onClose} />
      </div>
    </Sheet>
  )
}
