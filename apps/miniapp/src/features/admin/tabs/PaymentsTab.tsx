/**
 * Payments (spec 2, 8.2.8, 8.2.11; permission payments.read): every in-app
 * Paystack order with its state. A flagged order is money that arrived but
 * was not credited by itself; payments.manage can re-check it with Paystack
 * or resolve it (credit the player, or mark it refunded) with a reason.
 */
import { useState } from 'react'
import { ArrowLeft, RefreshCw, Search } from 'lucide-react'
import { PAYMENT_FLAG_LABELS, type PaymentFlagReason, type TopupOrderStatus } from '@raffwin/shared/topup'
import { TOPUP_ORDER_STATUSES, paymentResolveBody, type AdminPayment, type AdminPaymentDetail, type PaymentsSummary } from '@raffwin/shared/admin-web'
import { payments as api, PATHS } from '../api'
import { askConfirm } from '../ask'
import { fmt, naira, problemsOf, useAction, useLoad, usePaged, when } from '../hooks'
import { Badge, Button, Card, Empty, Err, Field, KeyValues, Loading, Notice, Segmented, TabHeading, TextArea, TextInput } from '../ui'

const STATUS_LABEL: Record<TopupOrderStatus, string> = {
  pending: 'Waiting',
  paid: 'Paid',
  flagged: 'Flagged',
  resolved_credited: 'Resolved: credited',
  resolved_refunded: 'Resolved: refunded',
  failed: 'Failed',
  abandoned: 'Not paid',
}
const METHOD_LABEL: Record<string, string> = { transfer: 'Bank transfer', card: 'Card', other: 'Other ways' }

function flagText(reason: string | null): string | null {
  if (!reason) return null
  return PAYMENT_FLAG_LABELS[reason as PaymentFlagReason] ?? reason
}

function StatusBadge({ status }: { status: TopupOrderStatus }) {
  return <Badge tone={status === 'flagged' ? 'solid' : status === 'paid' || status.startsWith('resolved') ? 'outline' : 'muted'}>{STATUS_LABEL[status] ?? status}</Badge>
}

export function PaymentsTab({ can, superAdmin }: { can: string[]; superAdmin: boolean }) {
  const [status, setStatus] = useState<TopupOrderStatus | ''>('')
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const list = usePaged<AdminPayment>(PATHS.payments(status, search))
  const summary = useLoad<PaymentsSummary>(PATHS.paymentsSummary())

  if (open) return <PaymentDetail id={open} canManage={can.includes('payments.manage')} superAdmin={superAdmin} onBack={() => setOpen(null)} />

  return (
    <>
      <TabHeading
        title="Payments"
        sub="Raffs bought in the app with Paystack. A flagged payment is money that arrived but was not credited by itself."
        aside={
          <Button size="sm" icon={<RefreshCw size={14} className={list.busy ? 'animate-spin' : undefined} />} onClick={list.reload}>
            Refresh
          </Button>
        }
      />
      {summary.data && (
        <div className="mb-4 grid grid-cols-2 gap-3 xl:grid-cols-4">
          <Card bodyClassName="p-3">
            <p className="text-[11.5px] font-bold uppercase tracking-wide text-neutral-500">Paid (all time)</p>
            <p className="text-[18px] font-extrabold">{naira(summary.data.paidNaira)}</p>
            <p className="text-[12px] text-neutral-600">{fmt(summary.data.paidCount)} payments</p>
          </Card>
          <Card bodyClassName="p-3">
            <p className="text-[11.5px] font-bold uppercase tracking-wide text-neutral-500">Paystack fees</p>
            <p className="text-[18px] font-extrabold">{naira(summary.data.paystackFeesNaira)}</p>
            <p className="text-[12px] text-neutral-600">known for {fmt(summary.data.feesKnownFor)} payments</p>
          </Card>
          <Card bodyClassName="p-3" className={summary.data.flaggedNaira > 0 ? 'border-black' : undefined}>
            <p className="text-[11.5px] font-bold uppercase tracking-wide text-neutral-500">Flagged money</p>
            <p className="text-[18px] font-extrabold">{naira(summary.data.flaggedNaira)}</p>
            <p className="text-[12px] text-neutral-600">waiting for an admin</p>
          </Card>
        </div>
      )}
      <Err message={summary.error} />
      <div className="mb-3 grid gap-2">
        <Segmented<TopupOrderStatus | ''>
          size="sm"
          options={[{ value: '', label: 'All' }, ...TOPUP_ORDER_STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] }))]}
          value={status}
          onChange={setStatus}
        />
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            setSearch(q.trim())
          }}
        >
          <TextInput className="min-w-[220px] flex-1" placeholder="Reference, username, phone or email" value={q} onChange={(e) => setQ(e.target.value)} />
          <Button type="submit" icon={<Search size={14} />}>
            Search
          </Button>
          {search && (
            <Button
              variant="ghost"
              onClick={() => {
                setQ('')
                setSearch('')
              }}
            >
              Clear
            </Button>
          )}
        </form>
      </div>
      <Err message={list.error} />
      {!list.loaded ? (
        <Loading rows={5} />
      ) : list.items.length === 0 ? (
        <Empty title={search || status ? 'No payments match' : 'No payments yet'}>Payments appear here once players buy Raffs in the app.</Empty>
      ) : (
        <Card bodyClassName="p-0">
          <ul className="divide-y divide-black/10">
            {list.items.map((p) => (
              <li key={p.id}>
                <button type="button" className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left hover:bg-neutral-50" onClick={() => setOpen(p.id)}>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2 text-[13.5px] font-bold">
                      {naira(p.naira)}
                      <StatusBadge status={p.status} />
                      {p.refundedAt && <Badge tone="dashed">Refund reported</Badge>}
                      {p.disputedAt && <Badge tone="dashed">Disputed</Badge>}
                    </span>
                    <span className="block text-[12px] text-neutral-600">
                      {p.username ? `@${p.username}` : 'A player'} · {METHOD_LABEL[p.method] ?? p.method} · <span className="font-mono">{p.reference}</span>
                    </span>
                    {p.flagReason && <span className="block text-[12px] font-semibold">{flagText(p.flagReason)}</span>}
                  </span>
                  <span className="text-right text-[12px] text-neutral-600">
                    {p.creditedRaffs !== null ? `${fmt(p.creditedRaffs)} Raffs` : `${fmt(p.baseRaffs + p.bonusRaffs)} Raffs ordered`}
                    <span className="block">{when(p.createdAt)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {list.cursor && (
        <Button className="mt-3" busy={list.busy} onClick={list.more}>
          Load more
        </Button>
      )}
    </>
  )
}

function PaymentDetail({ id, canManage, superAdmin, onBack }: { id: string; canManage: boolean; superAdmin: boolean; onBack: () => void }) {
  const { data: p, error, setData, reload } = useLoad<AdminPaymentDetail>(PATHS.payment(id))
  const action = useAction()
  const [done, setDone] = useState<string | null>(null)
  const [resolveAs, setResolveAs] = useState<'credit' | 'refunded' | null>(null)
  const [reason, setReason] = useState('')
  const [tried, setTried] = useState(false)

  const recheck = async () => {
    setDone(null)
    const r = await action.run(() => api.recheck(id))
    if (r) {
      setData(r.payment)
      setDone(r.message)
    }
  }

  const parsed = paymentResolveBody.safeParse({ action: resolveAs ?? 'credit', reason })
  const problems = parsed.success ? {} : problemsOf(parsed.error.issues)
  const resolve = async () => {
    setTried(true)
    if (!resolveAs || !parsed.success || !p) return
    const sure = await askConfirm(
      resolveAs === 'credit'
        ? `Credit ${p.username ? `@${p.username}` : 'this player'} for ${naira(p.paidNaira ?? p.naira)}? Paystack is checked again first, and the Raffs use this hour's price.`
        : `Mark this payment refunded? Nothing is credited. Do this only once the money has gone back to the player in Paystack.`,
      resolveAs === 'credit' ? (superAdmin ? 'Credit now' : 'Credit') : 'Mark refunded',
      resolveAs === 'refunded',
    )
    if (!sure) return
    const r = await action.run(() => api.resolve(id, parsed.data))
    if (r) {
      setData(r)
      setResolveAs(null)
      setReason('')
      setTried(false)
      setDone(resolveAs === 'credit' ? 'Credited. The player sees the Raffs now.' : 'Marked refunded.')
    }
  }

  return (
    <>
      <TabHeading
        title="Payment"
        aside={
          <Button size="sm" icon={<ArrowLeft size={14} />} onClick={onBack}>
            All payments
          </Button>
        }
      />
      <Err message={error ?? action.error} />
      {done && (
        <Notice tone="success" className="mb-3" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      {!p ? (
        <Loading rows={4} />
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          <Card
            title={
              <span className="flex flex-wrap items-center gap-2">
                {naira(p.naira)} <StatusBadge status={p.status} />
              </span>
            }
            subtitle={<span className="font-mono">{p.reference}</span>}
            actions={
              canManage ? (
                <Button size="sm" icon={<RefreshCw size={13} />} busy={action.busy} onClick={() => void recheck()}>
                  Recheck with Paystack
                </Button>
              ) : undefined
            }
          >
            {(p.refundedAt || p.disputedAt) && (
              <Notice tone="error" className="mb-3">
                {p.refundedAt && `Paystack reported a refund ${when(p.refundedAt)}. `}
                {p.disputedAt && `The payer opened a dispute ${when(p.disputedAt)}. `}
                Check it in Paystack before doing anything else.
              </Notice>
            )}
            {p.flagReason && (
              <p className="mb-3 text-[13px]">
                <span className="font-bold">Flagged: </span>
                {flagText(p.flagReason)}
                {p.flagDetail ? `. ${p.flagDetail}` : ''}
              </p>
            )}
            <KeyValues
              rows={[
                ['Player', p.username ? `@${p.username}` : p.userId],
                ['Method chosen', METHOD_LABEL[p.method] ?? p.method],
                ['Paid with', p.paystackChannel ?? '-'],
                ['Asked', naira(p.naira)],
                ['Paid', p.paidNaira !== null ? `${naira(p.paidNaira)}${p.paidCurrency && p.paidCurrency !== 'NGN' ? ` (${p.paidCurrency})` : ''}` : '-'],
                ['Paystack fee', p.feesNaira !== null ? naira(p.feesNaira) : '-'],
                ['Raffs ordered', `${fmt(p.baseRaffs)}${p.bonusRaffs ? ` + ${fmt(p.bonusRaffs)} bonus` : ''}`],
                ['Raffs credited', p.creditedRaffs !== null ? fmt(p.creditedRaffs) : '-', 'strong'],
                ['Ordered', when(p.createdAt)],
                ['Pay by', when(p.payBy)],
                ['Paid at', when(p.paidAt)],
                ['Credited at', when(p.creditedAt)],
                ['Settled by', p.settledVia ?? '-'],
                ['Last check', p.lastCheckedAt ? `${when(p.lastCheckedAt)}${p.lastVerifyStatus ? ` (${p.lastVerifyStatus})` : ''}` : '-'],
                ...(p.paystackDomain && p.paystackDomain !== 'live' ? ([['Paystack mode', p.paystackDomain]] as [string, string][]) : []),
                ...(p.initError ? ([['Why it failed', p.initError]] as [string, string][]) : []),
              ]}
            />
          </Card>
          <div className="grid content-start gap-4">
            {p.resolution && (
              <Card title={p.resolution === 'credit' ? 'Resolved: credited' : 'Resolved: refunded'}>
                <p className="text-[13px]">{p.resolveReason}</p>
                <p className="mt-1 text-[12px] text-neutral-500">
                  {p.resolvedBy ?? 'An admin'} · {when(p.resolvedAt)}
                </p>
              </Card>
            )}
            {p.status === 'flagged' && canManage && (
              <Card title="Resolve" subtitle="Credit the player, or mark the payment refunded once Paystack has sent the money back.">
                <div className="flex flex-wrap gap-2">
                  <Button variant={resolveAs === 'credit' ? 'solid' : 'outline'} onClick={() => setResolveAs('credit')}>
                    Credit the player
                  </Button>
                  <Button variant={resolveAs === 'refunded' ? 'solid' : 'outline'} onClick={() => setResolveAs('refunded')}>
                    Mark refunded
                  </Button>
                </div>
                {resolveAs && (
                  <div className="mt-3 grid gap-3">
                    <Field label="Why" aside={`${reason.trim().length}/10+`} error={tried ? problems.reason : undefined}>
                      <TextArea rows={3} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} invalid={tried && !!problems.reason} />
                    </Field>
                    <Button variant="solid" busy={action.busy} onClick={() => void resolve()}>
                      {resolveAs === 'credit' ? 'Credit' : 'Mark refunded'}
                    </Button>
                  </div>
                )}
              </Card>
            )}
            <Card title="Paystack events" subtitle="What Paystack sent for this reference, newest first.">
              {p.events.length === 0 ? (
                <p className="text-[13px] text-neutral-600">None received.</p>
              ) : (
                <ul className="grid gap-1 text-[12.5px]">
                  {p.events.map((e, i) => (
                    <li key={`${e.event}-${i}`} className="flex justify-between gap-2">
                      <span className="font-mono">{e.event}</span>
                      <span className="text-neutral-500">{when(e.receivedAt)}</span>
                    </li>
                  ))}
                </ul>
              )}
              <Button size="sm" variant="ghost" className="mt-2" onClick={reload}>
                Reload
              </Button>
            </Card>
          </div>
        </div>
      )}
    </>
  )
}
