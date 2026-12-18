import { useEffect, useLayoutEffect, useState } from 'react'
import { imageStyleOf, type ImageStyle } from '@raffwin/shared'
import type { PrizeKind } from '@/data/types'
import { imageSrc } from '@/services/mediaUrl'
import { cn } from './cn'
import { PrizeArt } from './PrizeArt'
import { BACKDROP_CLASS, containBox, type Size } from './photoStyle'

interface PrizeVisualProps {
  kind: PrizeKind
  hue: number
  imageUrl?: string | null
  /** Crop, position, spacing and look chosen by the admin; null = the whole photo, framed */
  imageStyle?: ImageStyle | null
  className?: string
  /** Frame for the photo (corners, outline, shadow); left off when the admin turns the frame off */
  rounded?: string
  /** Told when a photo fails to load (the illustration is shown instead) */
  onImageError?: (src: string) => void
  /** Told the photo's own size once it loads */
  onImageLoad?: (size: Size) => void
}

/** The size of an element's content box, kept up to date */
function useContentSize<T extends HTMLElement>() {
  // A callback ref, so measuring starts whenever the element appears
  const [el, setEl] = useState<T | null>(null)
  const [size, setSize] = useState<Size>({ w: 0, h: 0 })
  useLayoutEffect(() => {
    if (!el) return
    const measure = () => {
      const cs = getComputedStyle(el)
      const w = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
      const h = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)
      setSize((s) => (Math.abs(s.w - w) < 0.5 && Math.abs(s.h - h) < 0.5 ? s : { w, h }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [el])
  return [setEl, size] as const
}

/**
 * The raffle's photo when it has one, fading in once loaded; the drawn
 * illustration otherwise, and also while the photo loads or if it fails.
 *
 * 'whole' shows the entire photo in the largest box of its own shape that
 * fits, so a square photo stays square in a wide card and a cut-out PNG
 * keeps its see-through edges. 'fill' covers the area and crops the edges,
 * around the admin's focus point. Zoom and spacing work in both.
 */
export function PrizeVisual({ kind, hue, imageUrl, imageStyle, className, rounded = 'rounded-2xl', onImageError, onImageLoad }: PrizeVisualProps) {
  const src = imageSrc(imageUrl)
  const st = imageStyleOf(imageStyle)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [natural, setNatural] = useState<Size>({ w: 0, h: 0 })
  const [areaRef, area] = useContentSize<HTMLSpanElement>()
  useEffect(() => setState('loading'), [src])

  if (!src || state === 'failed') return <PrizeArt kind={kind} hue={hue} className={className} />

  const panel = st.backdrop !== 'none'
  const frame = st.frame ? rounded : ''
  const box = st.fit === 'fill' || !natural.w || !area.w || !area.h ? null : containBox(area, natural)
  const origin = `${st.x}% ${st.y}%`

  return (
    <span className={cn('relative block', className)}>
      {state === 'loading' && <PrizeArt kind={kind} hue={hue} className="absolute inset-0 h-full w-full opacity-40" />}
      <span
        ref={areaRef}
        className={cn('absolute inset-0 flex items-center justify-center', panel && cn('overflow-hidden', BACKDROP_CLASS[st.backdrop], frame))}
        style={{ padding: `${st.padding}%` }}
      >
        <span
          className={cn(
            'relative block overflow-hidden transition-opacity duration-500 ease-out',
            !panel && frame,
            panel && st.frame && st.padding > 0 && 'rounded-[10px]',
            state === 'ready' ? 'opacity-100' : 'opacity-0',
          )}
          style={box ? { width: box.w, height: box.h } : { width: '100%', height: '100%' }}
        >
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onLoad={(e) => {
              const size = { w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight }
              setNatural(size)
              onImageLoad?.(size)
              setState('ready')
            }}
            onError={() => {
              console.warn('[prize] photo did not load; showing the illustration', src)
              setState('failed')
              onImageError?.(src)
            }}
            className={cn('block h-full w-full', st.fit === 'fill' ? 'object-cover' : 'object-contain')}
            style={{
              objectPosition: origin,
              transform: st.zoom > 1 ? `scale(${st.zoom})` : undefined,
              transformOrigin: origin,
            }}
          />
        </span>
      </span>
    </span>
  )
}
