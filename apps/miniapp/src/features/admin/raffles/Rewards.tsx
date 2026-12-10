/**
 * Consolation rewards (money guard): airtime and data an admin sends by hand
 * from the airtime provider, then marks as sent here with the network and the
 * provider's reference. The winner is told by the bot. Raffs rewards are paid
 * by the draw itself and only listed.
 */
import { useState } from 'react'
import type { AdminReward } from '@raffwin/shared/admin-types'
import { adminCall } from '../adminSession'
import { fmt, naira, useAction, useLoad, when } from '../hooks'
import { Badge, Button, Card, Empty, Err, Field, Select, TextInput } from '../ui'

const NETWORKS = ['MTN', 'Airtel', 'Glo', '9mobile'] as const

/** Guess from the number's prefix; the admin always confirms (numbers move between networks) */
function guessNetwork(phone: string | null): (typeof NETWORKS)[number] {
  const local = (phone ?? '').replace(/^\+?234/, '0')
  const p = local.slice(0, 4)
  if (['0701', '0708', '0802', '0808', '0812', '0901', '0902', '0904', '0907', '0912'].includes(p)) return 'Airtel'
  if (['0705', '0805', '0807', '0811', '0815', '0905', '0915'].includes(p)) return 'Glo'
  if (['0809', '0817', '0818', '0908', '0909'].includes(p)) return '9mobile'
  return 'MTN'
}

function what(r: AdminReward): string {
  return r.kind === 'raffs' ? `${fmt(r.raffs)} Raffs (${naira(r.amountNaira)})` : `${naira(r.amountNaira)} ${r.kind}`
}

export function RewardRow({ reward, canSend, onChange }: { reward: AdminReward; canSend: boolean; onChange: (r: AdminReward) => void }) {
  const [open, setOpen] = useState(false)
  const [network, setNetwork] = useState<(typeof NETWORKS)[number]>(() => guessNetwork(reward.phone))
  const [reference, setReference] = useState('')
  const action = useAction()
  const send = () =>
    void action.run(() => adminCall<AdminReward>('POST', `/rewards/${reward.id}/sent`, { network, reference })).then((r) => {
      if (!r) return
      setOpen(false)
      onChange(r)
    })

  return (
    <li className="rounded-lg border border-black/15 p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-bold">{what(reward)}</span>
        <span className="text-[13px]">{reward.username ? `@${reward.username}` : 'Deleted account'}</span>
        <span className="text-[13px] text-neutral-600">ticket {reward.ticket}</span>
        <span className="ml-auto">
          {reward.status === 'pending' ? <Badge tone="solid">to send</Badge> : reward.status === 'sent' ? <Badge>sent</Badge> : <Badge tone="muted">in wallet</Badge>}
        </span>
      </div>
      <p className="mt-1 text-[12.5px] text-neutral-600">
        {reward.raffleName}
        {reward.kind !== 'raffs' && <> · phone <span className="font-semibold text-black">{reward.phone ?? 'none on file'}</span></>}
        {reward.status === 'sent' && (
          <>
            {' '}
            · {reward.network}, ref {reward.sentReference}, by {reward.sentBy ?? 'an admin'} {when(reward.sentAt)}
          </>
        )}
      </p>
      {reward.status === 'pending' && canSend && !open && (
        <Button size="sm" variant="solid" className="mt-2" onClick={() => setOpen(true)}>
          I have sent it
        </Button>
      )}
      {open && (
        <div className="mt-3 grid gap-2 sm:grid-cols-[140px_minmax(0,1fr)_auto] sm:items-end">
          <Field label="Network">
            <Select value={network} onChange={(e) => setNetwork(e.target.value as (typeof NETWORKS)[number])}>
              {NETWORKS.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </Select>
          </Field>
          <Field label="Top-up reference">
            <TextInput value={reference} maxLength={120} placeholder="From the airtime provider" onChange={(e) => setReference(e.target.value)} />
          </Field>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="solid" busy={action.busy} disabled={reference.trim().length < 3} onClick={send}>
              Mark sent
            </Button>
          </div>
          <Err message={action.error} className="sm:col-span-3" />
        </div>
      )}
    </li>
  )
}

export function RewardList({ rewards, canSend, onChange }: { rewards: AdminReward[]; canSend: boolean; onChange: (r: AdminReward) => void }) {
  return (
    <ul className="grid gap-2">
      {rewards.map((r) => (
        <RewardRow key={r.id} reward={r} canSend={canSend} onChange={onChange} />
      ))}
    </ul>
  )
}

/** Raffles tab: every airtime and data reward still to send. Hidden when there are none. */
export function PendingRewards({ canSend }: { canSend: boolean }) {
  const { data, error, reload } = useLoad<AdminReward[]>('/rewards/pending', 30_000)
  if (error) return <Err message={error} />
  if (!data) return null
  if (data.length === 0) return null
  return (
    <Card title={`Consolation rewards to send (${data.length})`} subtitle="Send each from your airtime provider, then mark it sent. The winner is told by the bot.">
      {data.length ? <RewardList rewards={data} canSend={canSend} onChange={() => reload()} /> : <Empty title="Nothing to send" />}
    </Card>
  )
}
