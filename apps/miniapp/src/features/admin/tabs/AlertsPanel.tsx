/**
 * Open admin alerts, shown first on the Overview (spec 3.7): flagged
 * payments, failing providers and the like, each acknowledged with a note of
 * what was done. A server without the alerts routes answers 404: the panel
 * then says so in one line instead of looking like "no alerts".
 */
import { useCallback, useEffect, useState } from 'react'
import { BellRing } from 'lucide-react'
import type { AdminAlert, AlertsPage } from '@raffwin/shared/admin-web'
import { errorMessage, isApiError } from '@/api/errors'
import { adminCall } from '../adminSession'
import { alerts as api, PATHS } from '../api'
import { askText } from '../ask'
import { useAction, when } from '../hooks'
import { Badge, Button, Card, Err, Notice } from '../ui'

type State = { kind: 'loading' } | { kind: 'missing' } | { kind: 'error'; message: string } | { kind: 'ready'; page: AlertsPage }

export function AlertsPanel({ canAck }: { canAck: boolean }) {
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [showAll, setShowAll] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const ack = useAction()

  const load = useCallback(() => {
    adminCall<AlertsPage>('GET', PATHS.alerts(showAll ? 'all' : 'open')).then(
      (page) => setState({ kind: 'ready', page }),
      (e: unknown) => {
        // 404: this server has no alerts routes yet; anything else is a real failure to show
        if (isApiError(e, 'NOT_FOUND')) setState({ kind: 'missing' })
        else setState({ kind: 'error', message: errorMessage(e) })
      },
    )
  }, [showAll])
  useEffect(() => {
    load()
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') load()
    }, 30_000)
    return () => window.clearInterval(id)
  }, [load])

  const acknowledge = async (a: AdminAlert) => {
    setDone(null)
    const note = await askText(`Acknowledge "${a.title}"? Say what was done about it.`, { confirm: 'Acknowledge', placeholder: 'At least 3 characters', multiline: true })
    if (!note) return
    const r = await ack.run(() => api.acknowledge(a.id, note))
    if (r) {
      setDone('Acknowledged.')
      load()
    }
  }

  if (state.kind === 'loading') return null
  if (state.kind === 'missing') return <p className="text-[12px] text-neutral-500">Alerts are not available on this server yet.</p>
  if (state.kind === 'error') return <Err message={`Alerts could not be loaded: ${state.message}`} />

  const { page } = state
  if (!showAll && page.items.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-neutral-600">
        <BellRing size={14} /> No open alerts.
        <Button size="sm" variant="ghost" onClick={() => setShowAll(true)}>
          Show past alerts
        </Button>
      </div>
    )
  }
  return (
    <Card
      className={page.open > 0 ? 'border-black' : undefined}
      title={
        <span className="flex items-center gap-2">
          <BellRing size={15} /> Alerts {page.open > 0 && <Badge tone="solid">{page.open} open</Badge>}
        </span>
      }
      actions={
        <Button size="sm" variant="ghost" onClick={() => setShowAll((v) => !v)}>
          {showAll ? 'Open only' : 'Show past alerts'}
        </Button>
      }
    >
      <Err message={ack.error} />
      {done && (
        <Notice tone="success" className="mb-3" onClose={() => setDone(null)}>
          {done}
        </Notice>
      )}
      {page.items.length === 0 ? (
        <p className="text-[13px] text-neutral-600">Nothing here.</p>
      ) : (
        <ul className="grid gap-2">
          {page.items.map((a) => (
            <li key={a.id} className={a.acknowledgedAt ? 'rounded-lg border border-black/10 p-3 opacity-70' : 'rounded-lg border border-black/25 p-3'}>
              <div className="flex flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 text-[13.5px] font-bold">
                    {a.title}
                    <Badge tone={a.severity === 'critical' || a.severity === 'high' ? 'solid' : 'outline'}>{a.severity}</Badge>
                  </p>
                  <p className="mt-0.5 whitespace-pre-line text-[12.5px] leading-snug text-neutral-700">{a.body}</p>
                  <p className="mt-1 text-[11.5px] text-neutral-500">
                    {when(a.createdAt)}
                    {a.acknowledgedAt && ` · acknowledged by ${a.acknowledgedBy ?? 'an admin'} ${when(a.acknowledgedAt)}${a.ackNote ? `: ${a.ackNote}` : ''}`}
                  </p>
                </div>
                {!a.acknowledgedAt && canAck && (
                  <Button size="sm" busy={ack.busy} onClick={() => void acknowledge(a)}>
                    Acknowledge
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
