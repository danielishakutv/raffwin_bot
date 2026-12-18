/**
 * The Books (spec 4.3, 8.4.7; books.read to see, books.write to change):
 * money in bank accounts, cash and wallets outside Raffle Win. Nothing here
 * changes the Finance report. Entries are never edited or deleted, only
 * voided with a reason; a transfer's two legs are written and voided together.
 * Every Save carries an idempotency key, so a retry after a dropped
 * connection returns the same entry instead of writing a second one.
 */
import { useEffect, useMemo, useState } from 'react'
import { ArrowLeftRight, Download, Minus, Pencil, Plus, RefreshCw } from 'lucide-react'
import {
  BOOK_ACCOUNT_KINDS,
  BOOK_ACCOUNT_KIND_LABELS,
  BOOK_CATEGORIES,
  BOOK_CATEGORY_LABELS,
  BOOK_ENTRY_CATEGORIES,
  BOOK_MAX_KOBO,
  BOOKS_VS_EXPENSES,
  bookAccountBody,
  bookEntryBody,
  bookTransferBody,
  type BookAccount,
  type BookAccountKind,
  type BookCategory,
  type BookDirection,
  type BookEntry,
} from '@raffwin/shared/admin-web'
import { books as api, PATHS } from '../api'
import { askConfirm, askText } from '../ask'
import { problemsOf, useAction, useLoad, usePaged, when } from '../hooks'
import { Badge, Button, Card, Empty, Err, Field, Loading, Notice, Select, TabHeading, TextArea, TextInput } from '../ui'
import { koboNaira, koboText, lagosToday, nairaToKobo, newKey } from './books-money'

type Form = { kind: 'in' | 'out' | 'transfer' } | { kind: 'account'; account: BookAccount | null }

export function BooksTab({ can }: { can: string[] }) {
  const write = can.includes('books.write')
  const accounts = useLoad<BookAccount[]>(PATHS.bookAccounts)
  const [form, setForm] = useState<Form | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [filters, setFilters] = useState({ account: '', from: '', to: '', direction: '', category: '', show: 'all' })
  const entries = usePaged<BookEntry>(PATHS.bookEntries(filters))
  const action = useAction()
  const [showArchived, setShowArchived] = useState(false)

  const live = (accounts.data ?? []).filter((a) => !a.archivedAt)
  const shown = showArchived ? (accounts.data ?? []) : live
  const refresh = () => {
    accounts.reload()
    entries.reload()
  }
  const finished = (message: string) => {
    setForm(null)
    setDone(message)
    refresh()
  }

  const voidEntry = async (e: BookEntry) => {
    setDone(null)
    const reason = await askText(
      e.transferGroupId ? `Void this transfer of ${koboNaira(e.amountKobo)}? Both of its legs are voided. Say why.` : `Void ${koboNaira(e.amountKobo)} ${e.direction === 'in' ? 'in to' : 'out of'} ${e.accountName}? Say why.`,
      { confirm: 'Void', danger: true, placeholder: 'At least 5 characters' },
    )
    if (!reason) return
    const r = await action.run(() => api.voidEntry(e.id, reason))
    if (r) finished(r.entries.length > 1 ? 'Voided, with its other leg.' : 'Voided.')
  }

  const archive = async (a: BookAccount) => {
    setDone(null)
    if (!(await askConfirm(`Archive "${a.name}"? Its entries stay in the Books; no new ones can be added to it.`, 'Archive', true))) return
    const r = await action.run(() => api.archiveAccount(a.id))
    if (r) finished(`"${a.name}" is archived.`)
  }

  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const exportCsv = () => void action.run(() => api.exportCsv(from || undefined, to || undefined))

  return (
    <>
      <TabHeading
        title="Books"
        sub={BOOKS_VS_EXPENSES}
        aside={
          <Button size="sm" icon={<RefreshCw size={14} className={accounts.busy || entries.busy ? 'animate-spin' : undefined} />} onClick={refresh}>
            Refresh
          </Button>
        }
      />
      <Err message={accounts.error ?? action.error} />
      {done && (
        <Notice tone="success" className="mb-3" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}

      {write && !form && (
        <div className="mb-4 flex flex-wrap gap-2">
          <Button variant="solid" icon={<Plus size={14} />} disabled={live.length === 0} onClick={() => setForm({ kind: 'in' })}>
            Money in
          </Button>
          <Button icon={<Minus size={14} />} disabled={live.length === 0} onClick={() => setForm({ kind: 'out' })}>
            Money out
          </Button>
          <Button icon={<ArrowLeftRight size={14} />} disabled={live.length < 2} onClick={() => setForm({ kind: 'transfer' })}>
            Transfer
          </Button>
          <Button variant="ghost" icon={<Plus size={14} />} onClick={() => setForm({ kind: 'account', account: null })}>
            New account
          </Button>
        </div>
      )}
      {form?.kind === 'account' && <AccountForm account={form.account} onCancel={() => setForm(null)} onSaved={finished} />}
      {(form?.kind === 'in' || form?.kind === 'out') && <EntryForm direction={form.kind} accounts={live} onCancel={() => setForm(null)} onSaved={finished} />}
      {form?.kind === 'transfer' && <TransferForm accounts={live} onCancel={() => setForm(null)} onSaved={finished} />}

      {/* Accounts */}
      {!accounts.data ? (
        <Loading rows={2} />
      ) : accounts.data.length === 0 ? (
        <Empty title="No accounts yet">{write ? 'Add the bank accounts, cash and wallets the business uses, with their balance today.' : 'A colleague who can write the Books adds them.'}</Empty>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {shown.map((a) => (
              <Card
                key={a.id}
                className={a.archivedAt ? 'opacity-60' : undefined}
                bodyClassName="p-3"
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    {a.name}
                    <Badge tone="muted">{BOOK_ACCOUNT_KIND_LABELS[a.kind]}</Badge>
                    {a.archivedAt && <Badge tone="dashed">Archived</Badge>}
                  </span>
                }
                actions={
                  write && !a.archivedAt ? (
                    <Button size="sm" variant="ghost" icon={<Pencil size={13} />} onClick={() => setForm({ kind: 'account', account: a })}>
                      Edit
                    </Button>
                  ) : undefined
                }
              >
                <p className={a.balanceKobo < 0 ? 'text-[20px] font-extrabold underline decoration-2' : 'text-[20px] font-extrabold'}>{koboNaira(a.balanceKobo)}</p>
                <p className="text-[12px] text-neutral-600">
                  Opening {koboNaira(a.openingBalanceKobo)} · in {koboNaira(a.inKobo)} · out {koboNaira(a.outKobo)}
                </p>
                {a.note && <p className="mt-1 text-[12px] text-neutral-500">{a.note}</p>}
                {write && !a.archivedAt && (
                  <Button size="sm" variant="ghost" className="mt-1 px-0" onClick={() => void archive(a)}>
                    Archive
                  </Button>
                )}
              </Card>
            ))}
          </div>
          {accounts.data.length !== live.length && (
            <Button size="sm" variant="ghost" className="mt-2" onClick={() => setShowArchived((v) => !v)}>
              {showArchived ? 'Hide archived accounts' : `Show archived accounts (${accounts.data.length - live.length})`}
            </Button>
          )}
        </>
      )}

      {/* Entries */}
      <h3 className="mb-2 mt-6 text-[15px] font-extrabold">Entries</h3>
      <div className="mb-3 grid gap-2 sm:grid-cols-3 xl:grid-cols-6">
        <Select aria-label="Account" value={filters.account} onChange={(e) => setFilters({ ...filters, account: e.target.value })}>
          <option value="">Every account</option>
          {(accounts.data ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </Select>
        <Select aria-label="Direction" value={filters.direction} onChange={(e) => setFilters({ ...filters, direction: e.target.value })}>
          <option value="">In and out</option>
          <option value="in">Money in</option>
          <option value="out">Money out</option>
        </Select>
        <Select aria-label="Category" value={filters.category} onChange={(e) => setFilters({ ...filters, category: e.target.value })}>
          <option value="">Every category</option>
          {BOOK_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {BOOK_CATEGORY_LABELS[c]}
            </option>
          ))}
        </Select>
        <TextInput type="date" aria-label="From" value={filters.from} max={filters.to || undefined} onChange={(e) => setFilters({ ...filters, from: e.target.value })} />
        <TextInput type="date" aria-label="To" value={filters.to} min={filters.from || undefined} onChange={(e) => setFilters({ ...filters, to: e.target.value })} />
        <Select aria-label="Voided entries" value={filters.show} onChange={(e) => setFilters({ ...filters, show: e.target.value })}>
          <option value="all">Show voided too</option>
          <option value="live">Hide voided</option>
        </Select>
      </div>
      <Err message={entries.error} />
      {!entries.loaded ? (
        <Loading rows={4} />
      ) : entries.items.length === 0 ? (
        <Empty title="No entries match" />
      ) : (
        <Card bodyClassName="p-0">
          <ul className="divide-y divide-black/10">
            {entries.items.map((e) => (
              <li key={e.id} className={e.voidedAt ? 'flex flex-wrap items-start gap-3 px-4 py-3 opacity-55' : 'flex flex-wrap items-start gap-3 px-4 py-3'}>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 text-[13.5px] font-bold">
                    <span className={e.voidedAt ? 'line-through' : undefined}>
                      {e.direction === 'in' ? '+' : '-'}
                      {koboNaira(e.amountKobo)}
                    </span>
                    <span className="font-semibold text-neutral-700">{e.accountName}</span>
                    <Badge tone="muted">{BOOK_CATEGORY_LABELS[e.category] ?? e.category}</Badge>
                    {e.category === 'sales_settlement' && <Badge tone="dashed">already counted in Cash received</Badge>}
                    {e.voidedAt && <Badge tone="solid">Voided</Badge>}
                  </p>
                  <p className="text-[12.5px] text-neutral-700">{e.note}</p>
                  <p className="text-[11.5px] text-neutral-500">
                    {e.occurredOn}
                    {e.counterparty ? ` · ${e.counterparty}` : ''}
                    {e.reference ? ` · ref ${e.reference}` : ''}
                    {e.raffleName ? ` · ${e.raffleName}` : ''} · by {e.createdBy}
                    {e.voidedAt ? ` · voided by ${e.voidedBy ?? 'an admin'} ${when(e.voidedAt)}: ${e.voidReason ?? ''}` : ''}
                  </p>
                </div>
                {write && !e.voidedAt && (
                  <Button size="sm" variant="ghost" busy={action.busy} onClick={() => void voidEntry(e)}>
                    Void
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {entries.cursor && (
        <Button className="mt-3" busy={entries.busy} onClick={entries.more}>
          Load more
        </Button>
      )}

      <Card className="mt-6" title="Export" subtitle="Every entry in the period as a CSV file, voided ones marked.">
        <div className="flex flex-wrap items-end gap-2">
          <Field label="From (optional)">
            <TextInput type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label="To (optional)">
            <TextInput type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
          </Field>
          <Button icon={<Download size={14} />} busy={action.busy} onClick={exportCsv}>
            Download CSV
          </Button>
        </div>
      </Card>
    </>
  )
}

/**
 * The idempotency key for a form: one per Save press, kept while nothing in
 * the form changes so pressing Save again after a lost answer replays the same
 * write; any change, or a successful save, makes a new one.
 */
function useSaveKey(values: unknown): string {
  const sig = JSON.stringify(values)
  // A successful save closes the form, so the next one starts with a new key
  return useMemo(() => {
    void sig // the key belongs to these exact values
    return newKey()
  }, [sig])
}

function AmountField({ value, onChange, error, label = 'Amount (₦)' }: { value: string; onChange: (v: string) => void; error?: string; label?: string }) {
  const kobo = nairaToKobo(value)
  return (
    <Field label={label} error={error} aside={kobo !== null && kobo > 0 ? koboNaira(kobo) : 'Up to two decimals'}>
      <TextInput inputMode="decimal" placeholder="0.00" value={value} invalid={!!error} onChange={(e) => onChange(e.target.value.replace(/[^0-9.,]/g, ''))} />
    </Field>
  )
}

function amountProblem(text: string): string | undefined {
  if (!text.trim()) return 'Enter an amount'
  const k = nairaToKobo(text)
  if (k === null) return 'Use digits with up to two decimals, like 12500.50'
  if (k < 1) return 'Enter an amount'
  if (k > BOOK_MAX_KOBO) return 'That is more than the Books take in one entry'
  return undefined
}

function EntryForm({ direction, accounts, onCancel, onSaved }: { direction: BookDirection; accounts: BookAccount[]; onCancel: () => void; onSaved: (m: string) => void }) {
  const [v, setV] = useState({ accountId: accounts[0]?.id ?? '', amount: '', category: (direction === 'in' ? 'sales_settlement' : 'operations') as Exclude<BookCategory, 'transfer'>, occurredOn: lagosToday(), counterparty: '', note: '', reference: '' })
  const [tried, setTried] = useState(false)
  const save = useAction()
  const idempotencyKey = useSaveKey(v)
  const body = {
    accountId: v.accountId,
    direction,
    amountKobo: nairaToKobo(v.amount) ?? 0,
    category: v.category,
    occurredOn: v.occurredOn,
    counterparty: v.counterparty.trim() || undefined,
    note: v.note,
    reference: v.reference.trim() || undefined,
    idempotencyKey,
  }
  const parsed = bookEntryBody.safeParse(body)
  const problems: Record<string, string | undefined> = parsed.success ? {} : problemsOf(parsed.error.issues)
  problems.amountKobo = amountProblem(v.amount)
  if (v.occurredOn > lagosToday()) problems.occurredOn = 'Not a day in the future'
  const ok = parsed.success && !problems.amountKobo && !problems.occurredOn

  const submit = async () => {
    setTried(true)
    if (!ok || !parsed.success) return
    const r = await save.run(() => api.addEntry(parsed.data))
    if (r) onSaved(`${direction === 'in' ? 'Money in' : 'Money out'} of ${koboNaira(r.amountKobo)} recorded on ${r.accountName}.`)
  }
  const err = (k: string) => (tried ? problems[k] : undefined)

  return (
    <Card className="mb-4" title={direction === 'in' ? 'Money in' : 'Money out'} subtitle={BOOKS_VS_EXPENSES}>
      <form
        className="grid gap-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Account" error={err('accountId')}>
            <Select value={v.accountId} onChange={(e) => setV({ ...v, accountId: e.target.value })}>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({koboNaira(a.balanceKobo)})
                </option>
              ))}
            </Select>
          </Field>
          <AmountField value={v.amount} onChange={(amount) => setV({ ...v, amount })} error={err('amountKobo')} />
          <Field label="Category" error={err('category')} hint={v.category === 'sales_settlement' ? 'Already counted in Finance as Cash received; it is not added again.' : undefined}>
            <Select value={v.category} onChange={(e) => setV({ ...v, category: e.target.value as typeof v.category })}>
              {BOOK_ENTRY_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {BOOK_CATEGORY_LABELS[c]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Date" error={err('occurredOn')}>
            <TextInput type="date" max={lagosToday()} value={v.occurredOn} onChange={(e) => setV({ ...v, occurredOn: e.target.value })} />
          </Field>
          <Field label={direction === 'in' ? 'From (optional)' : 'Paid to (optional)'} error={err('counterparty')}>
            <TextInput maxLength={120} value={v.counterparty} onChange={(e) => setV({ ...v, counterparty: e.target.value })} />
          </Field>
          <Field label="Bank or processor reference (optional)" error={err('reference')}>
            <TextInput maxLength={120} value={v.reference} onChange={(e) => setV({ ...v, reference: e.target.value })} />
          </Field>
        </div>
        <Field label="What it was for" error={err('note')}>
          <TextArea rows={2} maxLength={300} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} />
        </Field>
        <Err message={save.error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="solid" busy={save.busy}>
            Save
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  )
}

function TransferForm({ accounts, onCancel, onSaved }: { accounts: BookAccount[]; onCancel: () => void; onSaved: (m: string) => void }) {
  const [v, setV] = useState({ fromAccountId: accounts[0]?.id ?? '', toAccountId: accounts[1]?.id ?? '', amount: '', occurredOn: lagosToday(), note: '' })
  const [tried, setTried] = useState(false)
  const save = useAction()
  const idempotencyKey = useSaveKey(v)
  const parsed = bookTransferBody.safeParse({ fromAccountId: v.fromAccountId, toAccountId: v.toAccountId, amountKobo: nairaToKobo(v.amount) ?? 0, occurredOn: v.occurredOn, note: v.note, idempotencyKey })
  const problems: Record<string, string | undefined> = parsed.success ? {} : problemsOf(parsed.error.issues)
  problems.amountKobo = amountProblem(v.amount)
  if (v.occurredOn > lagosToday()) problems.occurredOn = 'Not a day in the future'
  const err = (k: string) => (tried ? problems[k] : undefined)
  const name = (id: string) => accounts.find((a) => a.id === id)?.name ?? 'the account'

  const submit = async () => {
    setTried(true)
    if (!parsed.success || problems.amountKobo || problems.occurredOn) return
    const r = await save.run(() => api.transfer(parsed.data))
    if (r) onSaved(`Moved ${koboNaira(parsed.data.amountKobo)} from ${name(v.fromAccountId)} to ${name(v.toAccountId)}.`)
  }

  return (
    <Card className="mb-4" title="Transfer between accounts" subtitle="Moves money; it is neither money in nor money out in the totals. Both legs are voided together.">
      <form
        className="grid gap-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="From" error={err('fromAccountId')}>
            <Select value={v.fromAccountId} onChange={(e) => setV({ ...v, fromAccountId: e.target.value })}>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({koboNaira(a.balanceKobo)})
                </option>
              ))}
            </Select>
          </Field>
          <Field label="To" error={err('toAccountId')}>
            <Select value={v.toAccountId} onChange={(e) => setV({ ...v, toAccountId: e.target.value })}>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </Field>
          <AmountField value={v.amount} onChange={(amount) => setV({ ...v, amount })} error={err('amountKobo')} />
          <Field label="Date" error={err('occurredOn')}>
            <TextInput type="date" max={lagosToday()} value={v.occurredOn} onChange={(e) => setV({ ...v, occurredOn: e.target.value })} />
          </Field>
        </div>
        <Field label="What it was for" error={err('note')}>
          <TextArea rows={2} maxLength={300} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} />
        </Field>
        <Err message={save.error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="solid" busy={save.busy}>
            Save
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  )
}

function AccountForm({ account, onCancel, onSaved }: { account: BookAccount | null; onCancel: () => void; onSaved: (m: string) => void }) {
  const [v, setV] = useState({
    name: account?.name ?? '',
    kind: (account?.kind ?? 'bank') as BookAccountKind,
    opening: account ? koboText(account.openingBalanceKobo) : '0.00',
    note: account?.note ?? '',
  })
  const [tried, setTried] = useState(false)
  const save = useAction()
  // The opening balance is fixed once the account has an entry (the server refuses a change)
  const locked = !!account && account.entries > 0
  useEffect(() => {
    if (locked && account) setV((cur) => ({ ...cur, opening: koboText(account.openingBalanceKobo) }))
  }, [locked, account])
  const openingKobo = nairaToKobo(v.opening || '0', true)
  const parsed = bookAccountBody.safeParse({ name: v.name, kind: v.kind, openingBalanceKobo: openingKobo ?? 0, note: v.note })
  const problems: Record<string, string | undefined> = parsed.success ? {} : problemsOf(parsed.error.issues)
  if (openingKobo === null) problems.openingBalanceKobo = 'Use digits with up to two decimals; a minus sign for an overdraft'
  const err = (k: string) => (tried ? problems[k] : undefined)

  const submit = async () => {
    setTried(true)
    if (!parsed.success || openingKobo === null) return
    const r = await save.run(() => (account ? api.updateAccount(account.id, parsed.data) : api.createAccount(parsed.data)))
    if (r) onSaved(account ? `"${r.name}" is saved.` : `"${r.name}" is added with ${koboNaira(r.openingBalanceKobo)}.`)
  }

  return (
    <Card className="mb-4" title={account ? `Edit "${account.name}"` : 'New account'}>
      <form
        className="grid gap-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Name" error={err('name')}>
            <TextInput maxLength={60} value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
          </Field>
          <Field label="Kind">
            <Select value={v.kind} onChange={(e) => setV({ ...v, kind: e.target.value as BookAccountKind })}>
              {BOOK_ACCOUNT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {BOOK_ACCOUNT_KIND_LABELS[k]}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Opening balance (₦)"
            error={err('openingBalanceKobo')}
            hint={locked ? 'Fixed: the account has entries. Correct it with a money in or out entry.' : 'What is in it today. A minus sign for an overdraft.'}
          >
            <TextInput inputMode="decimal" disabled={locked} value={v.opening} onChange={(e) => setV({ ...v, opening: e.target.value.replace(/[^0-9.,-]/g, '') })} />
          </Field>
        </div>
        <Field label="Note (optional)" error={err('note')}>
          <TextInput maxLength={300} value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} />
        </Field>
        <Err message={save.error} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="solid" busy={save.busy}>
            {account ? 'Save' : 'Add account'}
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  )
}
