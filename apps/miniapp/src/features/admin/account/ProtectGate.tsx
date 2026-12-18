/**
 * "Protect this account with an authenticator app" (spec 4.1, 8.4.4): shown
 * over the admin after a sign-in without one. It can be put off three times
 * (the count is kept by the server); after that it is required, and the API
 * answers only My account and sign out until an authenticator is confirmed.
 * Also shows the recovery codes of an enrolment made during sign-in, once.
 */
import { useState, type ReactNode } from 'react'
import { ShieldCheck } from 'lucide-react'
import { TOTP_PROMPT_MAX_DISMISSALS } from '@raffwin/shared/admin-web'
import { me as meApi } from '../api'
import { dropRecoveryCodes, setMe, useAdminSession } from '../adminSession'
import { useAction } from '../hooks'
import { RecoveryCodes } from '../secrets'
import { Button, Err } from '../ui'
import { TotpSetup } from './TotpSetup'

function Sheet({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center overflow-y-auto bg-black/40 sm:items-center sm:p-4" role="dialog" aria-modal aria-label={label}>
      <div className="admin-sheet relative max-h-full w-full max-w-md overflow-y-auto rounded-t-2xl bg-white p-5 shadow-[0_-10px_40px_rgba(0,0,0,0.25)] sm:rounded-2xl">{children}</div>
    </div>
  )
}

export function ProtectGate({ onLock }: { onLock: () => void }) {
  const { me, recoveryCodes } = useAdminSession()
  const action = useAction()
  const [setting, setSetting] = useState(false)
  if (!me) return null

  // An authenticator set up during sign-in: its ten codes come first, once
  if (recoveryCodes)
    return (
      <Sheet label="Your recovery codes">
        <RecoveryCodes codes={recoveryCodes} account={me.name} onDone={dropRecoveryCodes} />
      </Sheet>
    )

  if (me.totpEnrolled || !(me.protect.show || me.protect.mustEnrol)) return null
  const left = Math.max(0, TOTP_PROMPT_MAX_DISMISSALS - me.protect.dismissals)
  const required = me.protect.mustEnrol || left === 0

  return (
    <Sheet label="Protect this account">
      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-black text-white">
        <ShieldCheck size={20} />
      </span>
      <h2 className="mt-3 text-[17px] font-extrabold">Protect this account with an authenticator app</h2>
      <p className="mt-1.5 text-[13px] leading-relaxed text-neutral-700">
        You signed in without one. With an authenticator app, a stolen password and mailbox are not enough to open the admin. It takes a minute.
      </p>
      {required ? (
        <p className="mt-2 text-[12.5px] font-semibold">This is now required: until it is set up, only My account and Lock work.</p>
      ) : (
        <p className="mt-2 text-[12.5px] text-neutral-600">
          You can put this off {left} more time{left === 1 ? '' : 's'}. Then it is required.
        </p>
      )}
      <div className="mt-4">
        {setting ? (
          <TotpSetup account={me.name} onDone={(fresh) => setMe(fresh)} onCancel={() => setSetting(false)} />
        ) : (
          <>
            <Err message={action.error} />
            <div className="flex flex-wrap gap-2">
              <Button variant="solid" onClick={() => setSetting(true)}>
                Set it up now
              </Button>
              {!required ? (
                <Button
                  variant="ghost"
                  busy={action.busy}
                  onClick={() =>
                    void action.run(() => meApi.totpDismiss()).then((fresh) => {
                      if (fresh) setMe(fresh)
                    })
                  }
                >
                  Not now
                </Button>
              ) : (
                <Button variant="ghost" onClick={onLock}>
                  Lock the admin
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </Sheet>
  )
}
