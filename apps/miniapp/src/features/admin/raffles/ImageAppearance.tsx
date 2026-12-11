/**
 * How the raffle photo looks to players: whole or cropped, zoom, the part in
 * view (drag the card preview), space around it, what sits behind it, the
 * frame, and its size on the card. Nothing is re-uploaded: the settings are
 * saved with the raffle and applied wherever the photo is shown, so they can
 * be changed at any time, even while the raffle is open.
 */
import { useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { Move, RotateCcw } from 'lucide-react'
import {
  CUTOUT_IMAGE_STYLE,
  DEFAULT_IMAGE_STYLE,
  IMAGE_PADDING_MAX,
  IMAGE_ZOOM_MAX,
  imageStyleOf,
  type ImageBackdrop,
  type ImageFit,
  type ImageSize,
  type ImageStyle,
} from '@raffwin/shared'
import { cn } from '@/components/ui/cn'
import { CARD_PHOTO_PX, type Size } from '@/components/ui/photoStyle'
import { PrizeVisual } from '@/components/ui/PrizeVisual'
import { Button, Field, Segmented, Switch } from '../ui'
import type { PrizeKind } from './draft'

const PRESETS: { label: string; hint: string; style: ImageStyle }[] = [
  { label: 'Whole photo', hint: 'Nothing cut off', style: DEFAULT_IMAGE_STYLE },
  { label: 'Cut-out', hint: 'No background: no frame, room around it', style: CUTOUT_IMAGE_STYLE },
  { label: 'Fill the frame', hint: 'Edges cropped', style: { ...DEFAULT_IMAGE_STYLE, fit: 'fill' } },
  { label: 'On white', hint: 'Product on a white tile', style: { ...DEFAULT_IMAGE_STYLE, backdrop: 'white', padding: 6 } },
]

const same = (a: ImageStyle, b: ImageStyle) => (Object.keys(a) as (keyof ImageStyle)[]).every((k) => a[k] === b[k])
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

function shapeOf(n: Size): string {
  const r = n.w / n.h
  return r > 1.1 ? 'wide' : r < 0.9 ? 'tall' : 'square'
}

export function ImageAppearance({
  title = 'How the photo looks',
  url,
  kind,
  hue,
  value,
  onChange,
}: {
  title?: string
  url: string
  kind: PrizeKind
  hue: number
  value: ImageStyle | null
  onChange: (style: ImageStyle) => void
}) {
  const st = imageStyleOf(value)
  const put = (patch: Partial<ImageStyle>) => onChange({ ...st, ...patch })
  const [natural, setNatural] = useState<Size | null>(null)
  const gradient = `linear-gradient(150deg, hsl(${hue} 80% 48%) 0%, hsl(${(hue + 45) % 360} 85% 42%) 100%)`

  // Dragging the card preview moves the part of the photo in view
  const slot = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number; sx: number; sy: number; pxX: number; pxY: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const movable = st.fit === 'fill' || st.zoom > 1

  /** Screen pixels the photo moves for 1% of focus point, on each axis */
  const pixelsPerPercent = (): { pxX: number; pxY: number } => {
    const el = slot.current
    if (!el) return { pxX: 0, pxY: 0 }
    const pad = (el.clientWidth * st.padding) / 100
    const w = el.clientWidth - 2 * pad
    const h = el.clientHeight - 2 * pad
    let overX = 0
    let overY = 0
    if (st.fit === 'fill' && natural) {
      const cover = Math.max(w / natural.w, h / natural.h)
      overX = natural.w * cover - w
      overY = natural.h * cover - h
    }
    return { pxX: (overX * st.zoom + w * (st.zoom - 1)) / 100, pxY: (overY * st.zoom + h * (st.zoom - 1)) / 100 }
  }

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (!movable) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY, sx: st.x, sy: st.y, ...pixelsPerPercent() }
    setDragging(true)
  }
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d) return
    // The photo follows the finger: moving right brings its left side into view
    const x = d.pxX > 0.01 ? clamp(d.sx - (e.clientX - d.x) / d.pxX, 0, 100) : st.x
    const y = d.pxY > 0.01 ? clamp(d.sy - (e.clientY - d.y) / d.pxY, 0, 100) : st.y
    if (Math.abs(x - st.x) >= 0.25 || Math.abs(y - st.y) >= 0.25) put({ x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 })
  }
  const onUp = () => {
    drag.current = null
    setDragging(false)
  }

  const visual = (className: string, rounded: string, onLoad?: (s: Size) => void) => (
    <PrizeVisual kind={kind} hue={hue} imageUrl={url} imageStyle={st} rounded={rounded} className={className} onImageLoad={onLoad} />
  )

  return (
    <div className="admin-in grid gap-4 rounded-xl border border-black/10 bg-neutral-50 p-3 sm:p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <p className="text-[13px] font-bold text-black">{title}</p>
          <p className="text-[11.5px] text-neutral-500">
            {natural ? `${natural.w} x ${natural.h}, ${shapeOf(natural)}. ` : ''}Changes show at once below and in the player view; save the raffle to keep them.
          </p>
        </div>
        <Button size="sm" variant="ghost" icon={<RotateCcw size={13} />} disabled={same(st, DEFAULT_IMAGE_STYLE)} onClick={() => onChange(DEFAULT_IMAGE_STYLE)}>
          Reset
        </Button>
      </div>

      {/* Previews at the sizes players see */}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
        <div>
          <p className="mb-1 text-[11px] font-bold uppercase tracking-[0.08em] text-neutral-500">Raffle card{movable ? ' (drag to move)' : ''}</p>
          <div className="relative overflow-hidden rounded-2xl px-4 py-4" style={{ backgroundImage: gradient }}>
            <div
              ref={slot}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
              className={cn('relative mx-auto w-full max-w-[17rem] touch-none select-none', movable && (dragging ? 'cursor-grabbing' : 'cursor-grab'))}
              style={{ height: CARD_PHOTO_PX[st.size] }}
            >
              {visual('h-full w-full drop-shadow-[0_18px_24px_rgba(0,0,0,0.35)]', 'rounded-2xl ring-1 ring-white/25 shadow-[0_18px_30px_-8px_rgba(0,0,0,0.5)]', setNatural)}
              {movable && !dragging && (
                <span className="pointer-events-none absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-full bg-black/55 px-2 py-0.5 text-[10.5px] font-semibold text-white">
                  <Move size={11} /> Drag
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-end gap-3 sm:flex-col sm:items-start">
          <div>
            <p className="mb-1 text-[11px] font-bold uppercase tracking-[0.08em] text-neutral-500">Live draw</p>
            <div className="rounded-2xl bg-ink p-2.5">{visual('h-24 w-24', 'rounded-3xl ring-1 ring-white/20')}</div>
          </div>
          <div>
            <p className="mb-1 text-[11px] font-bold uppercase tracking-[0.08em] text-neutral-500">Lists</p>
            <div className="flex gap-2 rounded-2xl bg-ink p-2.5">
              <span className="block h-14 w-14 overflow-hidden rounded-xl" style={{ backgroundImage: gradient }}>
                {visual('h-full w-full', 'rounded-xl')}
              </span>
            </div>
          </div>
        </div>
      </div>

      <Field label="Quick looks" group>
        <div className="flex flex-wrap gap-1.5">
          {PRESETS.map((p) => {
            const on = same(st, p.style)
            return (
              <button
                key={p.label}
                type="button"
                aria-pressed={on}
                title={p.hint}
                onClick={() => onChange(p.style)}
                className={cn(
                  'rounded-lg border px-2.5 py-1.5 text-left text-[12px] font-semibold transition-colors',
                  on ? 'border-black bg-black text-white' : 'border-black/15 bg-white text-neutral-800 hover:border-black/40',
                )}
              >
                {p.label}
                <span className={cn('block text-[10.5px] font-medium', on ? 'text-white/70' : 'text-neutral-500')}>{p.hint}</span>
              </button>
            )
          })}
        </div>
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Fit" group hint={st.fit === 'whole' ? 'The entire photo shows, in its own shape. Nothing is cut off.' : 'The photo covers the frame; what sticks out is cropped. Drag the card to choose the part in view.'}>
          <Segmented<ImageFit>
            size="sm"
            value={st.fit}
            onChange={(fit) => put({ fit })}
            options={[
              { value: 'whole', label: 'Whole photo' },
              { value: 'fill', label: 'Fill and crop' },
            ]}
          />
        </Field>

        <Field label="Size on the card" group hint={`${CARD_PHOTO_PX[st.size]} px tall on the card and the details page.`}>
          <Segmented<ImageSize>
            size="sm"
            value={st.size}
            onChange={(size) => put({ size })}
            options={[
              { value: 'small', label: 'Small' },
              { value: 'medium', label: 'Medium' },
              { value: 'large', label: 'Large' },
            ]}
          />
        </Field>

        <Slider
          label="Zoom"
          value={st.zoom}
          min={1}
          max={IMAGE_ZOOM_MAX}
          step={0.05}
          shown={`${Math.round(st.zoom * 100)}%`}
          hint={st.zoom > 1 ? 'Zoomed in: drag the card to choose what stays in view.' : 'Zoom in to crop closer to the prize.'}
          onChange={(zoom) => put({ zoom })}
        />

        <Slider
          label="Space around"
          value={st.padding}
          min={0}
          max={IMAGE_PADDING_MAX}
          step={1}
          shown={`${st.padding}%`}
          hint="Breathing room between the photo and the edge. Good for cut-outs."
          onChange={(padding) => put({ padding })}
        />

        <Slider
          label="Left and right"
          value={st.x}
          min={0}
          max={100}
          step={1}
          shown={st.x < 45 ? 'Left' : st.x > 55 ? 'Right' : 'Centre'}
          disabled={!movable}
          hint={movable ? undefined : 'Used once the photo is zoomed in or set to fill.'}
          onChange={(x) => put({ x })}
        />

        <Slider
          label="Up and down"
          value={st.y}
          min={0}
          max={100}
          step={1}
          shown={st.y < 45 ? 'Top' : st.y > 55 ? 'Bottom' : 'Centre'}
          disabled={!movable}
          action={
            movable && (st.x !== 50 || st.y !== 50) ? (
              <button type="button" className="text-[11.5px] font-semibold underline" onClick={() => put({ x: 50, y: 50 })}>
                Centre
              </button>
            ) : undefined
          }
          onChange={(y) => put({ y })}
        />

        <Field label="Behind the photo" group hint="Fills the photo's area. White suits product shots; none lets the card colour show.">
          <Segmented<ImageBackdrop>
            size="sm"
            value={st.backdrop}
            onChange={(backdrop) => put({ backdrop })}
            options={[
              { value: 'none', label: 'Nothing' },
              { value: 'white', label: 'White' },
              { value: 'glass', label: 'Glass' },
              { value: 'dark', label: 'Dark' },
            ]}
          />
        </Field>

        <div className="grid content-start gap-1">
          <div className="flex items-center justify-between gap-3">
            <span className="text-[12.5px] font-semibold text-neutral-800">Rounded frame and outline</span>
            <Switch checked={st.frame} onChange={(frame) => put({ frame })} label="Rounded frame and outline" />
          </div>
          <span className="text-[11.5px] leading-snug text-neutral-500">Turn off for a cut-out, so the prize floats on the card with only its shadow.</span>
        </div>
      </div>
    </div>
  )
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  shown,
  hint,
  disabled,
  action,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  shown: string
  hint?: string
  disabled?: boolean
  action?: ReactNode
  onChange: (v: number) => void
}) {
  return (
    <div className={cn('grid content-start gap-1', disabled && 'opacity-50')}>
      <div className="flex items-baseline justify-between gap-2 text-[12.5px] font-semibold text-neutral-800">
        <span>{label}</span>
        <span className="flex items-baseline gap-2">
          {action}
          <span className="nums text-[11.5px] text-neutral-500">{shown}</span>
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-black disabled:cursor-not-allowed"
      />
      {hint && <span className="text-[11.5px] leading-snug text-neutral-500">{hint}</span>}
    </div>
  )
}
