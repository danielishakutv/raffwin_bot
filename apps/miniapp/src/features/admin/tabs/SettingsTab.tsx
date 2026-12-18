/**
 * Settings, split into Money / Integrations / Roles / My account / Danger zone
 * (spec 5.5). Each part shows only when this admin's role allows it; My
 * account is always there, and is the only part while an authenticator is
 * required (the API answers nothing else until one is confirmed).
 */
import { useEffect, useState } from 'react'
import type { AdminMe, AdminSettings } from '@raffwin/shared/admin-types'
import { adminCall } from '../adminSession'
import { MyAccount } from '../account/MyAccount'
import { useAction, useLoad } from '../hooks'
import { IntegrationsSection } from '../settings/IntegrationsSection'
import { RolesSection } from '../settings/RolesSection'
import { Button, Card, Err, Field, Loading, Notice, Segmented, TabHeading, TextInput } from '../ui'
import { DataReset } from './DataReset'
import { MoneyGuard } from './MoneyGuard'
import { RateAndSales } from './RateAndSales'
import { TeamRisk } from './TeamSecurity'
import { Equiv } from '../Equiv'

type Section = 'money' | 'integrations' | 'roles' | 'account' | 'danger'
const SECTION_KEY = 'raffwin_admin_settings_section'

function remembered(): Section | null {
  try {
    return sessionStorage.getItem(SECTION_KEY) as Section | null
  } catch (e) {
    // Storage blocked: start on the first section this admin may see
    console.warn('[admin] could not read the settings section', e)
    return null
  }
}

export function SettingsTab({ me, mustEnrol = false }: { me: AdminMe; mustEnrol?: boolean }) {
  const can = me.permissions as readonly string[]
  const superAdmin = me.role === 'super_admin'
  const sections: { value: Section; label: string }[] = mustEnrol
    ? [{ value: 'account', label: 'My account' }]
    : [
        ...(can.includes('settings.read') ? [{ value: 'money' as const, label: 'Money' }] : []),
        ...(can.includes('integrations.manage') ? [{ value: 'integrations' as const, label: 'Integrations' }] : []),
        ...(can.includes('roles.manage') ? [{ value: 'roles' as const, label: 'Roles' }] : []),
        { value: 'account' as const, label: 'My account' },
        { value: 'danger' as const, label: 'Danger zone' },
      ]
  const [picked, setPicked] = useState<Section | null>(remembered)
  const section = sections.some((s) => s.value === picked) ? (picked as Section) : sections[0].value
  const choose = (s: Section) => {
    setPicked(s)
    try {
      sessionStorage.setItem(SECTION_KEY, s)
    } catch (e) {
      console.warn('[admin] could not remember the settings section', e)
    }
  }

  return (
    <>
      <TabHeading title="Settings" />
      {mustEnrol && (
        <Notice tone="error" className="mb-4">
          Set up an authenticator app below. Until you do, the rest of the admin stays closed for this account.
        </Notice>
      )}
      {sections.length > 1 && <Segmented className="mb-4" options={sections} value={section} onChange={choose} />}
      {section === 'money' && <MoneySection can={can} superAdmin={superAdmin} />}
      {section === 'integrations' && <IntegrationsSection />}
      {section === 'roles' && <RolesSection me={me} />}
      {section === 'account' && <MyAccount me={me} />}
      {section === 'danger' && (
        <div className="grid gap-4 xl:grid-cols-2">
          <TeamRisk />
          {can.includes('system.reset') ? (
            <DataReset />
          ) : (
            <Card title="Reset data">
              <p className="text-[13px] text-neutral-600">Your role cannot reset data. A super admin can.</p>
            </Card>
          )}
        </div>
      )}
    </>
  )
}

function MoneySection({ can, superAdmin }: { can: readonly string[]; superAdmin: boolean }) {
  const { data: s, error, reload } = useLoad<AdminSettings>('/settings')
  const action = useAction()
  const [limits, setLimits] = useState<{ cap: string; daily: string } | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  useEffect(() => {
    if (s) setLimits({ cap: s.maxEntriesPerUserPerRaffle?.toString() ?? '', daily: s.dailySpendRaffs?.toString() ?? '' })
  }, [s])

  const saveLimits = () =>
    limits &&
    void action
      .run(() =>
        adminCall('PUT', '/settings/limits', {
          maxEntriesPerUserPerRaffle: limits.cap ? Number(limits.cap) : null,
          dailySpendRaffs: limits.daily ? Number(limits.daily) : null,
        }),
      )
      .then((r) => {
        if (r) {
          setMsg('Limits saved.')
          reload()
        }
      })

  return (
    <>
      <Err message={error ?? action.error} />
      {msg && (
        <Notice tone="success" className="mb-4" onClose={() => setMsg(null)}>
          {msg}
        </Notice>
      )}
      {!s || !limits ? (
        <Loading rows={2} />
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          <RateAndSales
            s={s}
            canChange={can.includes('settings.rate.request')}
            superAdmin={superAdmin}
            onDone={(m) => {
              setMsg(m)
              reload()
            }}
          />
          <div className="grid content-start gap-4">
            <MoneyGuard superAdmin={superAdmin} onDone={setMsg} />
            <Card title="Limits">
              <div className="grid gap-3 sm:grid-cols-2">
                {(
                  [
                    ['cap', 'Most entries per player per raffle', 'Empty = no cap'],
                    ['daily', 'Most Raffs per player per day on entries', 'Empty = no cap'],
                  ] as ['cap' | 'daily', string, string][]
                ).map(([k, label, hint]) => (
                  <Field key={k} label={label} hint={hint}>
                    <TextInput
                      inputMode="numeric"
                      value={limits[k]}
                      disabled={!can.includes('settings.limits.write')}
                      onChange={(e) => setLimits({ ...limits, [k]: e.target.value.replace(/[^0-9]/g, '') })}
                    />
                    {k === 'daily' && <Equiv raffs={limits[k]} />}
                  </Field>
                ))}
              </div>
              {can.includes('settings.limits.write') && (
                <Button variant="solid" className="mt-4" busy={action.busy} onClick={saveLimits}>
                  Save limits
                </Button>
              )}
            </Card>
          </div>
        </div>
      )}
    </>
  )
}
