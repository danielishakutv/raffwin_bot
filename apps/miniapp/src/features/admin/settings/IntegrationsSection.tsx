/**
 * Settings > Integrations (spec 3.2, 5.5, 8.2.3, 8.2.12, 8.3.4, 8.3.5): one
 * card each for Paystack, Termii and ZeptoMail. A stored secret is never sent
 * back by the server: its box shows only "Set, ends in 4f2a". Typing a new
 * value replaces it, leaving the box empty keeps it, Clear removes it.
 * Changing Termii's address or ZeptoMail's host clears the stored secret on
 * the server unless it is typed again in the same save, so the card asks for it.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { RefreshCw, Send } from 'lucide-react'
import {
  INTEGRATION_CONFIG,
  INTEGRATION_LABELS,
  INTEGRATION_SECRETS,
  PAYSTACK_WEBHOOK_NOTE,
  TERMII_CHANNELS,
  ZEPTOMAIL_HOSTS,
  paystackKeyProblem,
  type IntegrationKey,
  type IntegrationPutBody,
  type IntegrationsResponse,
  type IntegrationTestResult,
  type IntegrationView,
} from '@raffwin/shared/messaging'
import { env } from '@/services/env'
import { integrations as api, PATHS } from '../api'
import { askConfirm } from '../ask'
import { problemsOf, useAction, useLoad, when } from '../hooks'
import { CopyButton } from '../secrets'
import { Badge, Button, Card, Err, Field, Loading, Notice, PasswordInput, Select, Switch, TextInput } from '../ui'

const STATUS_LABEL: Record<IntegrationView['status'], string> = { not_set: 'Not set', set: 'Set', working: 'Working', failing: 'Failing' }
const STATUS_TONE: Record<IntegrationView['status'], 'solid' | 'outline' | 'muted' | 'dashed'> = { not_set: 'dashed', set: 'outline', working: 'solid', failing: 'solid' }

const SECRET_LABEL: Record<string, string> = { secretKey: 'Secret key', apiKey: 'API key', token: 'Send Mail token' }
const SECRET_HINT: Record<IntegrationKey, string> = {
  paystack: 'From the Paystack dashboard, Settings > API keys. sk_live_ on the live site, sk_test_ on the test site.',
  termii: 'From the Termii dashboard. It is sent only to the address below.',
  zeptomail: 'The Send Mail token of your ZeptoMail agent. A pasted "Zoho-enczapikey ..." is fine.',
}

/** Which config field, when changed, makes the server drop the stored secret (spec 8.3.4) */
const ADDRESS_FIELD: Partial<Record<IntegrationKey, string>> = { termii: 'baseUrl', zeptomail: 'host' }

/** The site this admin belongs to, for the Paystack key rule (the server checks it too) */
const SITE_ENV: 'development' | 'staging' | 'production' = env.appEnv

export function IntegrationsSection() {
  const { data, error, reload, setData, busy } = useLoad<IntegrationsResponse>(PATHS.integrations)
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[12.5px] leading-snug text-neutral-600">
          Keys are stored encrypted and never shown again. Every save is recorded by field name, never by value.
        </p>
        <Button size="sm" icon={<RefreshCw size={14} className={busy ? 'animate-spin' : undefined} />} onClick={reload}>
          Refresh
        </Button>
      </div>
      <Err message={error} />
      {data?.keyMissing && (
        <Notice tone="error" className="mb-3">
          Add ADMIN_DATA_KEY to the server settings first. Until it is there, nothing here can be saved and stored keys cannot be read.
        </Notice>
      )}
      {!data ? (
        <Loading rows={3} />
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {data.items.map((item) => (
            <IntegrationCard
              key={item.key}
              item={item}
              keyMissing={data.keyMissing}
              webhookUrl={item.key === 'paystack' ? data.paystackWebhookUrl : null}
              onSaved={(view) => setData({ ...data, items: data.items.map((i) => (i.key === view.key ? view : i)) })}
              onTested={reload}
            />
          ))}
        </div>
      )}
    </>
  )
}

type Draft = { config: Record<string, string>; secrets: Record<string, string>; cleared: Record<string, boolean> }

function draftOf(item: IntegrationView): Draft {
  const config: Record<string, string> = {}
  for (const [k, v] of Object.entries(item.config)) config[k] = v === null || v === undefined ? '' : String(v)
  return { config, secrets: {}, cleared: {} }
}

function IntegrationCard({
  item,
  keyMissing,
  webhookUrl,
  onSaved,
  onTested,
}: {
  item: IntegrationView
  keyMissing: boolean
  webhookUrl: string | null
  onSaved: (view: IntegrationView) => void
  onTested: () => void
}) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(item))
  const [done, setDone] = useState<string | null>(null)
  const [test, setTest] = useState<IntegrationTestResult | null>(null)
  const [to, setTo] = useState('')
  const save = useAction()
  const tester = useAction()
  // A fresh view from the server (save, refresh) resets the form to what is stored
  useEffect(() => setDraft(draftOf(item)), [item])

  const secretNames = INTEGRATION_SECRETS[item.key] as readonly string[]
  const addressField = ADDRESS_FIELD[item.key]
  const original = useMemo(() => draftOf(item).config, [item])
  const changedConfig = Object.fromEntries(Object.entries(draft.config).filter(([k, v]) => (original[k] ?? '') !== v))
  const typedSecrets = Object.fromEntries(Object.entries(draft.secrets).filter(([, v]) => v.trim() !== ''))
  const clearedSecrets = Object.keys(draft.cleared).filter((k) => draft.cleared[k])
  const dirty = Object.keys(changedConfig).length > 0 || Object.keys(typedSecrets).length > 0 || clearedSecrets.length > 0

  // Field problems before saving, with the same rules the server applies
  const problems: Record<string, string> = {}
  const parsed = INTEGRATION_CONFIG[item.key].safeParse({ ...original, ...draft.config })
  if (!parsed.success) Object.assign(problems, problemsOf(parsed.error.issues))
  if (item.key === 'paystack' && typedSecrets.secretKey) {
    const p = paystackKeyProblem(typedSecrets.secretKey.trim(), SITE_ENV)
    if (p) problems.secretKey = p
  }
  if (addressField && changedConfig[addressField] !== undefined) {
    for (const name of secretNames) {
      if (item.secrets[name]?.set && !typedSecrets[name] && !draft.cleared[name]) {
        problems[name] = 'You changed the address: paste the key again, or the stored one is cleared.'
      }
    }
  }
  const blocked = Object.keys(problems).length > 0

  const doSave = async () => {
    setDone(null)
    if (clearedSecrets.length > 0 && !(await askConfirm(`Clear the stored ${clearedSecrets.map((s) => SECRET_LABEL[s] ?? s).join(' and ')} of ${INTEGRATION_LABELS[item.key]}? Sends through it stop until a new one is saved.`, 'Clear and save', true))) return
    const body: IntegrationPutBody = {
      ...(Object.keys(changedConfig).length ? { config: changedConfig } : {}),
      ...(Object.keys(typedSecrets).length || clearedSecrets.length
        ? { secrets: { ...Object.fromEntries(clearedSecrets.map((s) => [s, null])), ...Object.fromEntries(Object.entries(typedSecrets).map(([k, v]) => [k, v.trim()])) } }
        : {}),
    }
    const view = await save.run(() => api.save(item.key, body))
    if (view) {
      setDone('Saved.')
      onSaved(view)
    }
  }

  const toggle = async (enabled: boolean) => {
    setDone(null)
    const view = await save.run(() => api.save(item.key, { enabled }))
    if (view) {
      setDone(enabled ? 'Switched on.' : 'Switched off. Nothing is sent through it until it is on again.')
      onSaved(view)
    }
  }

  const runTest = async () => {
    setTest(null)
    const r = await tester.run(() => api.test(item.key, item.key === 'paystack' ? undefined : to.trim()))
    if (r) {
      setTest(r)
      onTested()
    }
  }

  const field = (name: string, label: string, control: ReactNode, hint?: string) => (
    <Field key={name} label={label} hint={hint} error={problems[name]}>
      {control}
    </Field>
  )
  const text = (name: string, props: { inputMode?: 'email' | 'url' | 'text'; placeholder?: string } = {}) => (
    <TextInput
      value={draft.config[name] ?? ''}
      disabled={keyMissing}
      autoCapitalize="off"
      spellCheck={false}
      invalid={!!problems[name]}
      {...props}
      onChange={(e) => setDraft({ ...draft, config: { ...draft.config, [name]: e.target.value } })}
    />
  )

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          {INTEGRATION_LABELS[item.key]}
          <Badge tone={STATUS_TONE[item.status]}>{STATUS_LABEL[item.status]}</Badge>
          {item.key === 'paystack' && item.mode && <Badge tone="muted">{item.mode} key</Badge>}
        </span>
      }
      subtitle={item.status === 'failing' && item.lastTest ? `Last test failed: ${item.lastTest.message}` : item.lastTest ? `Last test ${when(item.lastTest.at)}: ${item.lastTest.message}` : 'Not tested yet.'}
      actions={<Switch label={item.enabled ? `Switch ${INTEGRATION_LABELS[item.key]} off` : `Switch ${INTEGRATION_LABELS[item.key]} on`} checked={item.enabled} busy={save.busy} disabled={keyMissing} onChange={(v) => void toggle(v)} />}
    >
      {item.problem && <Notice className="mb-3">{item.enabled ? `Not in use: ${item.problem}` : item.problem}</Notice>}
      <Err message={save.error} />
      {done && (
        <Notice tone="success" className="mb-3" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (dirty && !blocked) void doSave()
        }}
        noValidate
      >
        {secretNames.map((name) => {
          const stored = item.secrets[name]
          const placeholder = draft.cleared[name] ? 'Will be cleared on save' : stored?.set ? `Set, ends in ${stored.hint ?? '....'}` : 'Not set'
          return (
            <Field key={name} label={SECRET_LABEL[name] ?? name} hint={SECRET_HINT[item.key]} error={problems[name]}>
              <PasswordInput
                autoComplete="off"
                placeholder={placeholder}
                value={draft.secrets[name] ?? ''}
                disabled={keyMissing}
                invalid={!!problems[name]}
                onChange={(e) => setDraft({ ...draft, secrets: { ...draft.secrets, [name]: e.target.value }, cleared: { ...draft.cleared, [name]: false } })}
              />
              {stored?.set && !draft.cleared[name] && (
                <Button size="sm" variant="ghost" className="justify-self-start" disabled={keyMissing} onClick={() => setDraft({ ...draft, secrets: { ...draft.secrets, [name]: '' }, cleared: { ...draft.cleared, [name]: true } })}>
                  Clear the stored key
                </Button>
              )}
            </Field>
          )
        })}

        {item.key === 'paystack' && field('publicKey', 'Public key (optional)', text('publicKey', { placeholder: 'pk_live_...' }), 'Kept for later use; payments work without it.')}
        {item.key === 'termii' && (
          <>
            {field('baseUrl', 'Base URL', text('baseUrl', { inputMode: 'url', placeholder: 'https://v3.api.termii.com' }), 'The https address your Termii dashboard shows; it ends in termii.com.')}
            <div className="grid gap-3 sm:grid-cols-2">
              {field('senderId', 'Sender ID', text('senderId', { placeholder: 'N-Alert' }), '3 to 11 letters or digits, approved by Termii.')}
              {field(
                'channel',
                'Route',
                <Select value={draft.config.channel ?? 'dnd'} disabled={keyMissing} onChange={(e) => setDraft({ ...draft, config: { ...draft.config, channel: e.target.value } })}>
                  {TERMII_CHANNELS.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </Select>,
                'dnd reaches numbers on Do Not Disturb; use it for codes.',
              )}
            </div>
          </>
        )}
        {item.key === 'zeptomail' && (
          <>
            {field(
              'host',
              'Data centre',
              <Select value={draft.config.host ?? 'api.zeptomail.com'} disabled={keyMissing} onChange={(e) => setDraft({ ...draft, config: { ...draft.config, host: e.target.value } })}>
                {ZEPTOMAIL_HOSTS.map((h) => (
                  <option key={h} value={h}>
                    {h}
                  </option>
                ))}
              </Select>,
              'Where your ZeptoMail account lives.',
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              {field('fromAddress', 'From address', text('fromAddress', { inputMode: 'email', placeholder: 'hello@yourdomain' }), 'On a domain verified in ZeptoMail.')}
              {field('fromName', 'From name', text('fromName', { placeholder: 'Raffle Win' }))}
            </div>
            {field('replyTo', 'Reply-to (optional)', text('replyTo', { inputMode: 'email' }))}
          </>
        )}

        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="solid" busy={save.busy} disabled={!dirty || blocked || keyMissing}>
            Save
          </Button>
          {dirty && (
            <Button variant="ghost" onClick={() => setDraft(draftOf(item))}>
              Undo changes
            </Button>
          )}
        </div>
      </form>

      {item.key === 'paystack' && (
        <div className="mt-4 rounded-lg border border-black/15 p-3">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-neutral-600">Webhook address</p>
          {webhookUrl ? (
            <>
              <p className="mt-1 select-all break-all font-mono text-[13px] font-semibold">{webhookUrl}</p>
              <CopyButton value={webhookUrl} label="Copy address" className="mt-2" />
              <p className="mt-2 text-[12px] leading-snug text-neutral-700">{PAYSTACK_WEBHOOK_NOTE}</p>
            </>
          ) : (
            <p className="mt-1 text-[12.5px] text-neutral-600">The server has no public address set (PUBLIC_APP_URL), so there is no webhook address to show yet.</p>
          )}
        </div>
      )}

      <div className="mt-4 border-t border-black/10 pt-3">
        <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-neutral-600">Send test</p>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          {item.key !== 'paystack' && (
            <Field className="min-w-[200px] flex-1" label={item.key === 'termii' ? 'Phone number to text' : 'Email address'}>
              <TextInput
                inputMode={item.key === 'termii' ? 'tel' : 'email'}
                autoComplete={item.key === 'termii' ? 'tel' : 'email'}
                placeholder={item.key === 'termii' ? '0803 000 0000' : 'you@example.com'}
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </Field>
          )}
          <Button icon={<Send size={14} />} busy={tester.busy} disabled={dirty || (item.key !== 'paystack' && !to.trim())} onClick={() => void runTest()}>
            {item.key === 'paystack' ? 'Check the key (reads the balance)' : 'Send test'}
          </Button>
        </div>
        {dirty && <p className="mt-1 text-[11.5px] text-neutral-500">Save your changes first; the test uses what is stored.</p>}
        <Err message={tester.error} />
        {test && (
          <Notice tone={test.ok ? 'success' : 'error'} className="mt-2" onClose={() => setTest(null)}>
            {test.message}
          </Notice>
        )}
      </div>
    </Card>
  )
}
