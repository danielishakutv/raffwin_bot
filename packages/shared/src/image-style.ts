/**
 * How a raffle's photo is shown (11 Dec). Nothing here changes the stored
 * file: crop, position and spacing are applied when the photo is drawn, so an
 * admin can change them at any time without uploading again.
 *
 * fit 'whole': the entire photo is shown, never cut; the frame adapts to it.
 * fit 'fill':  the photo covers the frame and the edges are cropped; zoom and
 *              the focus point (x, y) choose which part stays in view.
 */
export const IMAGE_FITS = ['whole', 'fill'] as const
export const IMAGE_BACKDROPS = ['none', 'white', 'glass', 'dark'] as const
export const IMAGE_SIZES = ['small', 'medium', 'large'] as const

export type ImageFit = (typeof IMAGE_FITS)[number]
export type ImageBackdrop = (typeof IMAGE_BACKDROPS)[number]
export type ImageSize = (typeof IMAGE_SIZES)[number]

export const IMAGE_ZOOM_MAX = 3
export const IMAGE_PADDING_MAX = 30

export interface ImageStyle {
  fit: ImageFit
  /** 1 = as fitted; up to IMAGE_ZOOM_MAX, towards the focus point */
  zoom: number
  /** Focus point, 0-100 % from the left and from the top */
  x: number
  y: number
  /** Empty space around the photo, % of the frame's width (0-30) */
  padding: number
  /** What sits behind the photo inside its frame */
  backdrop: ImageBackdrop
  /** Rounded corners and a thin outline; off for cut-out (transparent) product shots */
  frame: boolean
  /** Height of the photo on the raffle card */
  size: ImageSize
}

/** One photo of a raffle's prize, with its own look */
export interface RaffleImage {
  url: string
  style: ImageStyle | null
}

/** Photos a raffle may have; the first is the cover (lists, live draw, history) */
export const MAX_RAFFLE_IMAGES = 6

/**
 * A raffle's photos in order. Raffles saved before photo sets have only the
 * single image_url: that one photo is the set.
 */
export function imagesOf(r: { images?: RaffleImage[] | null; imageUrl: string | null; imageStyle?: ImageStyle | null }): RaffleImage[] {
  if (r.images && r.images.length) return r.images
  return r.imageUrl ? [{ url: r.imageUrl, style: r.imageStyle ?? null }] : []
}

/** Raffles saved before 11 Dec, and new photos until the admin changes something */
export const DEFAULT_IMAGE_STYLE: ImageStyle = {
  fit: 'whole',
  zoom: 1,
  x: 50,
  y: 50,
  padding: 0,
  backdrop: 'none',
  frame: true,
  size: 'medium',
}

/** Starting point for a cut-out (transparent) product shot */
export const CUTOUT_IMAGE_STYLE: ImageStyle = { ...DEFAULT_IMAGE_STYLE, padding: 4, frame: false, size: 'large' }

const pick = <T extends string>(list: readonly T[], v: unknown, d: T): T => (list.includes(v as T) ? (v as T) : d)
const num = (v: unknown, min: number, max: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d)

/** A stored style, filled in and clamped; null or damaged values fall back to the default */
export function imageStyleOf(value: unknown): ImageStyle {
  if (!value || typeof value !== 'object') return DEFAULT_IMAGE_STYLE
  const v = value as Record<string, unknown>
  const d = DEFAULT_IMAGE_STYLE
  return {
    fit: pick(IMAGE_FITS, v.fit, d.fit),
    zoom: num(v.zoom, 1, IMAGE_ZOOM_MAX, d.zoom),
    x: num(v.x, 0, 100, d.x),
    y: num(v.y, 0, 100, d.y),
    padding: num(v.padding, 0, IMAGE_PADDING_MAX, d.padding),
    backdrop: pick(IMAGE_BACKDROPS, v.backdrop, d.backdrop),
    frame: typeof v.frame === 'boolean' ? v.frame : d.frame,
    size: pick(IMAGE_SIZES, v.size, d.size),
  }
}
