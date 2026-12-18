/**
 * Things shown once: a copy button, the recovery codes of an authenticator,
 * a one-time link. Same visual language as ui.tsx (black and white, a bordered
 * card that says it is shown once).
 */
import { useState, type ReactNode } from 'react'
import { Check as CheckIcon, Copy, Download } from 'lucide-react'
import { copy } from '@/services/platform'
import { Button } from './ui'

/** Copies a value and says so; a blocked clipboard is said too, never silent */
export function CopyButton({ value, label = 'Copy', size = 'sm', className }: { value: string; label?: string; size?: 'sm' | 'md'; className?: string }) {
  const [state, setState] = useState<'copied' | 'failed' | null>(null)
  return (
    <Button
      size={size}
      className={className}
      icon={state === 'copied' ? <CheckIcon size={13} /> : <Copy size={13} />}
      onClick={() =>
        void copy(value).then((ok) => {
          if (!ok) console.warn('[admin] the browser refused the clipboard')
          setState(ok ? 'copied' : 'failed')
          window.setTimeout(() => setState(null), 1800)
        })
      }
    >
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy blocked: select it instead' : label}
    </Button>
  )
}

/** A value to hand on, shown once in a bordered card */
export function ShownOnce({ title, value, children, onDone, doneLabel = 'I have saved it' }: { title: ReactNode; value: string; children?: ReactNode; onDone: () => void; doneLabel?: string }) {
  return (
    <div className="admin-in rounded-xl border-2 border-black bg-white p-4">
      <p className="text-[13px] font-bold">{title}</p>
      <p className="mt-2 select-all break-all rounded-lg bg-neutral-100 px-3 py-2 font-mono text-[14px] font-bold">{value}</p>
      {children && <div className="mt-2 text-[12px] leading-snug text-neutral-600">{children}</div>}
      <div className="mt-3 flex flex-wrap gap-2">
        <CopyButton value={value} />
        <Button size="sm" variant="solid" onClick={onDone}>
          {doneLabel}
        </Button>
      </div>
    </div>
  )
}

function saveText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * The ten recovery codes, shown this once (spec 4.1, 5.5). Each works one
 * time, in place of the authenticator code. The admin must say they saved
 * them before the card goes; the codes are never shown again.
 */
export function RecoveryCodes({ codes, account, onDone }: { codes: string[]; account: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false)
  const text = [
    `Raffle Win admin recovery codes for ${account}`,
    'Each code works once, in place of the 6-digit code from your authenticator app.',
    '',
    ...codes,
    '',
  ].join('\n')
  return (
    <div className="admin-in rounded-xl border-2 border-black bg-white p-4">
      <p className="text-[14px] font-bold">Your recovery codes</p>
      <p className="mt-1 text-[12.5px] leading-snug text-neutral-700">
        Shown once. Keep them somewhere safe and away from this computer. If you lose your phone, each code lets you sign in one time instead of the 6-digit code.
      </p>
      <ol className="mt-3 grid grid-cols-2 gap-1.5 rounded-lg bg-neutral-100 p-3 font-mono text-[14px] font-bold sm:grid-cols-2">
        {codes.map((c) => (
          <li key={c} className="select-all">
            {c}
          </li>
        ))}
      </ol>
      <div className="mt-3 flex flex-wrap gap-2">
        <CopyButton value={text} label="Copy all" />
        <Button size="sm" icon={<Download size={13} />} onClick={() => saveText('raffle-win-admin-recovery-codes.txt', text)}>
          Download
        </Button>
      </div>
      <label className="mt-3 flex cursor-pointer items-start gap-2 text-[13px]">
        <input type="checkbox" className="mt-0.5 h-4 w-4 accent-black" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I have saved these codes
      </label>
      <Button variant="solid" className="mt-3 w-full" disabled={!saved} onClick={onDone}>
        Done
      </Button>
    </div>
  )
}
