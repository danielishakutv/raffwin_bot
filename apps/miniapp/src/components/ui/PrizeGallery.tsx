import { animate, motion, useMotionValue, useReducedMotion } from 'framer-motion'
import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { RaffleImage } from '@raffwin/shared'
import type { PrizeKind } from '@/data/types'
import { haptics } from '@/services/haptics'
import { cn } from './cn'
import { PrizeVisual } from './PrizeVisual'

interface PrizeGalleryProps {
  kind: PrizeKind
  hue: number
  images: RaffleImage[]
  className?: string
  /** Frame for each photo (see PrizeVisual) */
  rounded?: string
  /** Dots and arrows on a light or dark surface */
  tone?: 'light' | 'dark'
}

/** A finger must travel this far sideways (and more sideways than down) before the photos follow it */
const LOCK = 6
/** Share of the width, or speed in px/ms, that turns a swipe into the next photo */
const FLIP_SHARE = 0.18
const FLIP_SPEED = 0.45

/**
 * The prize's photos, swiped one at a time. One photo is shown as it is.
 *
 * The photo area owns its gestures: a pointer that starts here never reaches
 * the raffle deck around it (native listener, so it stops before the deck's
 * own native listener), so swiping the photos never moves the deck; swiping
 * anywhere else on the card still does. Vertical moves are left to the page
 * (touch-action: pan-y). A tap still opens the raffle; a swipe never does.
 */
export function PrizeGallery({ kind, hue, images, className, rounded = 'rounded-2xl', tone = 'light' }: PrizeGalleryProps) {
  const count = images.length
  if (count <= 1) {
    return <PrizeVisual kind={kind} hue={hue} imageUrl={images[0]?.url ?? null} imageStyle={images[0]?.style} rounded={rounded} className={className} />
  }
  return <Slides key={images.map((i) => i.url).join('|')} kind={kind} hue={hue} images={images} className={className} rounded={rounded} tone={tone} />
}

function Slides({ kind, hue, images, className, rounded, tone }: Required<Omit<PrizeGalleryProps, 'className'>> & { className?: string }) {
  const count = images.length
  const box = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(0)
  const [width, setWidth] = useState(0)
  const x = useMotionValue(0)
  const reduce = useReducedMotion()
  const indexRef = useRef(0)
  const widthRef = useRef(0)
  indexRef.current = index
  widthRef.current = width

  useEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => setWidth(el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Settle on the current photo whenever it or the width changes
  useEffect(() => {
    if (!width) return
    const target = -index * width
    if (reduce) {
      x.set(target)
      return
    }
    const controls = animate(x, target, { type: 'spring', stiffness: 380, damping: 36, mass: 0.8 })
    return () => controls.stop()
  }, [index, width, reduce, x])

  const go = (next: number) => {
    const clamped = Math.max(0, Math.min(count - 1, next))
    if (clamped !== indexRef.current) haptics.select()
    setIndex(clamped)
    // Same index: spring back from wherever the finger left it
    if (clamped === indexRef.current && widthRef.current) {
      if (reduce) x.set(-clamped * widthRef.current)
      else animate(x, -clamped * widthRef.current, { type: 'spring', stiffness: 380, damping: 36 })
    }
  }
  const goRef = useRef(go)
  goRef.current = go

  // The gesture, on native listeners (see the comment above)
  useEffect(() => {
    const el = box.current
    if (!el) return
    let id: number | null = null
    let startX = 0
    let startY = 0
    let axis: 'x' | 'y' | null = null
    let swiped = false
    let samples: { t: number; x: number }[] = []

    const down = (e: PointerEvent) => {
      e.stopPropagation()
      if (e.button !== 0 || id !== null) return
      id = e.pointerId
      startX = e.clientX
      startY = e.clientY
      axis = null
      swiped = false
      samples = [{ t: e.timeStamp, x: e.clientX }]
    }
    const move = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      const dx = e.clientX - startX
      const dy = e.clientY - startY
      if (!axis) {
        if (Math.abs(dx) < LOCK && Math.abs(dy) < LOCK) return
        axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
        if (axis === 'x') {
          swiped = true
          el.setPointerCapture(e.pointerId)
        }
      }
      if (axis !== 'x') return
      e.preventDefault()
      const w = widthRef.current
      const at = indexRef.current
      // Past the first or last photo the pull is resisted
      const edge = (at === 0 && dx > 0) || (at === count - 1 && dx < 0)
      x.set(-at * w + (edge ? dx * 0.3 : dx))
      samples.push({ t: e.timeStamp, x: e.clientX })
      if (samples.length > 6) samples.shift()
    }
    const up = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      id = null
      if (axis !== 'x') return
      const dx = e.clientX - startX
      const first = samples[0]
      const last = samples[samples.length - 1]
      const speed = first && last && last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0
      const w = widthRef.current || 1
      const at = indexRef.current
      if (dx < -w * FLIP_SHARE || speed < -FLIP_SPEED) goRef.current(at + 1)
      else if (dx > w * FLIP_SHARE || speed > FLIP_SPEED) goRef.current(at - 1)
      else goRef.current(at)
    }
    const cancel = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      id = null
      if (axis === 'x') goRef.current(indexRef.current)
    }
    // A swipe is not a tap: the card behind must not open
    const click = (e: MouseEvent) => {
      if (!swiped) return
      swiped = false
      e.stopPropagation()
      e.preventDefault()
    }
    el.addEventListener('pointerdown', down)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', cancel)
    el.addEventListener('click', click, true)
    return () => {
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', cancel)
      el.removeEventListener('click', click, true)
    }
  }, [count, x])

  const arrow = (dir: -1 | 1) => {
    const hidden = dir < 0 ? index === 0 : index === count - 1
    return (
      <button
        type="button"
        aria-label={dir < 0 ? 'Previous photo' : 'Next photo'}
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation()
          go(index + dir)
        }}
        className={cn(
          'absolute top-1/2 z-10 hidden h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm transition-opacity [@media(hover:hover)]:flex',
          dir < 0 ? 'left-1.5' : 'right-1.5',
          hidden ? 'pointer-events-none opacity-0' : 'opacity-0 group-hover/gallery:opacity-100',
        )}
      >
        {dir < 0 ? <ChevronLeft size={18} /> : <ChevronRight size={18} />}
      </button>
    )
  }

  return (
    <div
      ref={box}
      role="group"
      aria-roledescription="carousel"
      aria-label={`Prize photos, ${index + 1} of ${count}`}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          e.stopPropagation()
          go(index + (e.key === 'ArrowRight' ? 1 : -1))
        }
      }}
      className={cn('group/gallery relative touch-pan-y select-none overflow-hidden outline-none', className)}
    >
      <motion.div className="flex h-full" style={{ x, width: width ? width * count : `${count * 100}%` }}>
        {images.map((img, i) => (
          <div key={`${img.url}-${i}`} className="h-full shrink-0" style={{ width: width || `${100 / count}%` }} aria-hidden={i !== index}>
            <PrizeVisual kind={kind} hue={hue} imageUrl={img.url} imageStyle={img.style} rounded={rounded} className="h-full w-full" />
          </div>
        ))}
      </motion.div>
      {arrow(-1)}
      {arrow(1)}
      {/* Where you are in the set */}
      <div className="pointer-events-none absolute inset-x-0 bottom-1.5 flex justify-center gap-1" aria-hidden>
        {images.map((img, i) => (
          <span
            key={`${img.url}-${i}`}
            className={cn(
              'h-1.5 rounded-full shadow-[0_0_0_1px_rgba(0,0,0,0.18)] transition-[width,opacity] duration-300',
              i === index ? 'w-4 opacity-100' : 'w-1.5 opacity-60',
              tone === 'light' ? 'bg-white' : 'bg-black',
            )}
          />
        ))}
      </div>
    </div>
  )
}
