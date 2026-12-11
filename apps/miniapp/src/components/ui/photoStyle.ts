import type { ImageBackdrop, ImageSize } from '@raffwin/shared'

/** Height of the photo on the raffle card, by the admin's chosen size */
export const CARD_PHOTO_HEIGHT: Record<ImageSize, string> = {
  small: 'h-32',
  medium: 'h-40',
  large: 'h-52',
}

/** In px, for previews that draw the card's photo area at its real size */
export const CARD_PHOTO_PX: Record<ImageSize, number> = { small: 128, medium: 160, large: 208 }

export const BACKDROP_CLASS: Record<ImageBackdrop, string> = {
  none: '',
  white: 'bg-white',
  glass: 'bg-white/15 backdrop-blur-sm',
  dark: 'bg-black/35',
}

export interface Size {
  w: number
  h: number
}

/** The largest box of the photo's shape that fits inside `area` */
export function containBox(area: Size, photo: Size): Size {
  if (!area.w || !area.h || !photo.w || !photo.h) return area
  const scale = Math.min(area.w / photo.w, area.h / photo.h)
  return { w: photo.w * scale, h: photo.h * scale }
}

/**
 * True when a noticeable share of the picture is see-through (a cut-out
 * product shot), sampled on a small copy so it is quick on any phone.
 */
export function hasTransparency(source: CanvasImageSource, width: number, height: number): boolean {
  const side = 48
  const canvas = document.createElement('canvas')
  canvas.width = side
  canvas.height = Math.max(1, Math.round((side * height) / Math.max(1, width)))
  const g = canvas.getContext('2d', { willReadFrequently: true })
  if (!g) return false
  g.drawImage(source, 0, 0, canvas.width, canvas.height)
  const { data } = g.getImageData(0, 0, canvas.width, canvas.height)
  let clear = 0
  for (let i = 3; i < data.length; i += 4) if ((data[i] ?? 255) < 245) clear++
  return clear / (data.length / 4) > 0.01
}
