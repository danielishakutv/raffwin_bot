/**
 * The admin page (docs/WEB-APP-SPEC.md 5.5, 8.5.1): forwards to the admin
 * host when the build names one, opens the password reset page when the
 * address is a reset link, otherwise resumes this tab's session if there is
 * one; AdminScreen shows the sign-in form when there is not.
 * The player app never boots here.
 *
 * No router: the admin switches tabs in its own state, and its only other
 * page (the reset) is decided once from the address before anything renders.
 */
import { useEffect, useState } from 'react'
import { resumeBrowser, takeResetFromUrl } from './adminSession'
import { AdminReset } from './AdminReset'
import { AdminScreen } from './AdminScreen'
import { movedAdminUrl } from './browserMode'

export function BrowserAdmin() {
  const [moved] = useState(movedAdminUrl)
  // Read once: takeResetFromUrl moves the token into memory and tidies the address
  const [reset, setReset] = useState(() => !moved && takeResetFromUrl())
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (moved) {
      // The admin has its own host: /admin on the player host goes there
      window.location.replace(moved)
      return
    }
    document.title = 'Raffle Win admin'
    if (reset) return
    // resumeBrowser never rejects; it reports its own problems on the sign-in form
    void resumeBrowser().then(() => setReady(true))
  }, [moved, reset])

  if (moved) return <div className="fixed inset-0 z-40 bg-neutral-50" aria-label="Opening the admin" role="status" />
  if (reset) return <AdminReset onClose={() => setReset(false)} />
  if (!ready) return <div className="fixed inset-0 z-40 bg-neutral-50" aria-label="Loading the admin" role="status" />
  return <AdminScreen />
}
