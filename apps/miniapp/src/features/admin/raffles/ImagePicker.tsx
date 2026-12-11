/**
 * The raffle's photos (up to 6, cover first): upload several at once or
 * import from an https link, reorder, choose the cover, remove, and set how
 * each one looks. Every photo is re-encoded on this phone to under 500 KB
 * and stored on the API, so players never download a heavy or hotlinked image.
 */
import { useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, ImagePlus, Link2, Star, Trash2, Upload } from 'lucide-react'
import { CUTOUT_IMAGE_STYLE, DEFAULT_IMAGE_STYLE, MAX_RAFFLE_IMAGES, type ImageStyle, type RaffleImage } from '@raffwin/shared'
import { errorMessage } from '@/api/errors'
import { cn } from '@/components/ui/cn'
import { PrizeVisual } from '@/components/ui/PrizeVisual'
import { shrinkPhoto } from '@/services/media'
import { adminFetchBlob, adminUpload } from '../adminSession'
import { Button, Field, Notice, Segmented, TextInput } from '../ui'
import type { PrizeKind } from './draft'
import { ImageAppearance } from './ImageAppearance'

interface Uploaded {
  id: string
  url: string
  sizeBytes: number
  width: number | null
  height: number | null
}

type Mode = 'upload' | 'link'
type Status = { kind: 'idle' } | { kind: 'working'; text: string } | { kind: 'done'; text: string } | { kind: 'error'; text: string }
type Update = (change: (prev: RaffleImage[]) => RaffleImage[]) => void

const kb = (n: number) => `${Math.max(1, Math.round(n / 1000))} KB`

export function ImagePicker({ images, onChange, kind, hue }: { images: RaffleImage[]; onChange: Update; kind: PrizeKind; hue: number }) {
  const [mode, setMode] = useState<Mode>('upload')
  const [link, setLink] = useState('')
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const [selected, setSelected] = useState(0)
  const fileRef = useRef<HTMLInputElement>(null)
  const working = status.kind === 'working'
  const room = MAX_RAFFLE_IMAGES - images.length
  const sel = Math.min(selected, Math.max(0, images.length - 1))
  const current = images[sel]
  const gradient = `linear-gradient(150deg, hsl(${hue} 80% 48%) 0%, hsl(${(hue + 45) % 360} 85% 42%) 100%)`

  /** Shrink under 500 KB, upload, and add the stored copy to the end of the set. */
  const store = async (original: Blob, label: string): Promise<string> => {
    setStatus({ kind: 'working', text: `${label}: optimising ${kb(original.size)}...` })
    const { blob, width, height, transparent } = await shrinkPhoto(original)
    setStatus({ kind: 'working', text: `${label}: uploading ${kb(blob.size)}...` })
    const res = await adminUpload<Uploaded>('/media', blob)
    // A cut-out floats on the card with room around it; JPEG (no transparency on this phone) sits on white instead
    const cutout = transparent && blob.type !== 'image/jpeg'
    const style: ImageStyle = cutout ? CUTOUT_IMAGE_STYLE : transparent ? { ...DEFAULT_IMAGE_STYLE, backdrop: 'white', padding: 6 } : DEFAULT_IMAGE_STYLE
    onChange((prev) => (prev.length >= MAX_RAFFLE_IMAGES ? prev : [...prev, { url: res.url, style }]))
    // Past the end selects the last photo: the one just added
    setSelected(MAX_RAFFLE_IMAGES)
    return `${width} x ${height}, ${kb(res.sizeBytes)}${transparent ? (cutout ? ', no background: shown without a frame' : ', no background: saved on white') : ''}${width < 500 && height < 500 ? ', small: may look soft' : ''}`
  }

  const upload = async (files: File[]) => {
    const take = files.slice(0, room)
    const notes: string[] = []
    const failed: string[] = []
    for (const [i, file] of take.entries()) {
      try {
        notes.push(await store(file, take.length > 1 ? `Photo ${i + 1} of ${take.length}` : 'Photo'))
      } catch (e) {
        failed.push(`${file.name}: ${errorMessage(e)}`)
      }
    }
    const skipped = files.length - take.length
    const done = notes.length ? `Added ${notes.length} photo${notes.length === 1 ? '' : 's'} (${notes.join('; ')}).` : ''
    const extra = skipped ? ` ${skipped} not added: a raffle holds at most ${MAX_RAFFLE_IMAGES} photos.` : ''
    if (failed.length) setStatus({ kind: 'error', text: `${done} Not added: ${failed.join('; ')}.${extra}`.trim() })
    else setStatus({ kind: 'done', text: `${done}${extra} Save the raffle to keep them.` })
  }

  const importLink = async () => {
    const url = link.trim()
    if (!/^https:\/\/[^\s"'<>]+$/i.test(url)) {
      setStatus({ kind: 'error', text: 'Use a full address that starts with https://' })
      return
    }
    try {
      setStatus({ kind: 'working', text: 'Fetching the image...' })
      const original = await adminFetchBlob('/media/fetch', { url })
      const note = await store(original, 'Imported')
      setLink('')
      setStatus({ kind: 'done', text: `Added (${note}). Save the raffle to keep it.` })
    } catch (e) {
      setStatus({ kind: 'error', text: errorMessage(e) })
    }
  }

  const move = (from: number, to: number) => {
    onChange((prev) => {
      if (to < 0 || to >= prev.length) return prev
      const next = [...prev]
      const [item] = next.splice(from, 1)
      if (item) next.splice(to, 0, item)
      return next
    })
    setSelected(to)
  }
  const remove = (i: number) => {
    onChange((prev) => prev.filter((_, j) => j !== i))
    setSelected(Math.max(0, i - 1))
    setStatus({ kind: 'idle' })
  }
  const setStyle = (style: ImageStyle) => onChange((prev) => prev.map((img, j) => (j === sel ? { ...img, style } : img)))

  return (
    <div className="grid gap-4">
      {/* The set: tap one to choose it */}
      <div>
        <p className="mb-1.5 flex items-baseline justify-between text-[12.5px] font-semibold text-neutral-800">
          <span>Photos</span>
          <span className="text-[11.5px] font-medium text-neutral-500">
            {images.length} of {MAX_RAFFLE_IMAGES}
            {images.length > 1 ? ' · players swipe through them on the card' : ''}
          </span>
        </p>
        <div className="flex flex-wrap gap-2">
          {images.map((img, i) => (
            <button
              key={`${img.url}-${i}`}
              type="button"
              aria-label={`Photo ${i + 1}${i === 0 ? ' (cover)' : ''}`}
              aria-pressed={i === sel}
              onClick={() => setSelected(i)}
              className={cn('relative h-[76px] w-[76px] overflow-hidden rounded-xl transition-shadow', i === sel ? 'ring-2 ring-black ring-offset-2' : 'ring-1 ring-black/15')}
              style={{ backgroundImage: gradient }}
            >
              <PrizeVisual kind={kind} hue={hue} imageUrl={img.url} imageStyle={img.style} rounded="rounded-lg" className="h-full w-full" />
              <span className="absolute left-1 top-1 rounded-full bg-black/65 px-1.5 text-[10px] font-bold leading-4 text-white">{i === 0 ? 'Cover' : i + 1}</span>
            </button>
          ))}
          {room > 0 && (
            <button
              type="button"
              disabled={working}
              onClick={() => (mode === 'upload' ? fileRef.current?.click() : document.getElementById('raffle-image-link')?.focus())}
              className="flex h-[76px] w-[76px] flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed border-black/25 text-[11px] font-semibold text-neutral-600 hover:border-black/50 disabled:opacity-50"
            >
              {working ? <span className="h-5 w-5 animate-spin rounded-full border-2 border-black border-t-transparent" /> : <ImagePlus size={18} />}
              {images.length ? 'Add more' : 'Add photo'}
            </button>
          )}
        </div>
        {current && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[12px] font-semibold text-neutral-700">Photo {sel + 1}{sel === 0 ? ' (cover)' : ''}:</span>
            {sel > 0 && (
              <Button size="sm" variant="ghost" icon={<Star size={13} />} onClick={() => move(sel, 0)}>
                Make cover
              </Button>
            )}
            {images.length > 1 && (
              <>
                <Button size="sm" variant="ghost" icon={<ChevronLeft size={14} />} disabled={sel === 0} onClick={() => move(sel, sel - 1)}>
                  Earlier
                </Button>
                <Button size="sm" variant="ghost" icon={<ChevronRight size={14} />} disabled={sel === images.length - 1} onClick={() => move(sel, sel + 1)}>
                  Later
                </Button>
              </>
            )}
            <Button size="sm" variant="ghost" icon={<Trash2 size={13} />} disabled={working} onClick={() => remove(sel)}>
              Remove
            </Button>
          </div>
        )}
      </div>

      {/* Adding */}
      {room > 0 && (
        <div className="grid min-w-0 content-start gap-3">
          <Segmented<Mode>
            size="sm"
            value={mode}
            onChange={(m) => {
              setMode(m)
              setStatus({ kind: 'idle' })
            }}
            options={[
              { value: 'upload', label: <><Upload size={13} /> Upload</> },
              { value: 'link', label: <><Link2 size={13} /> Image link</> },
            ]}
          />
          {mode === 'upload' ? (
            <div className="admin-in grid gap-2">
              <input
                ref={fileRef}
                type="file"
                multiple
                accept="image/jpeg,image/png,image/webp,image/*"
                className="hidden"
                onChange={(e) => {
                  const files = [...(e.target.files ?? [])]
                  e.target.value = ''
                  if (files.length) void upload(files)
                }}
              />
              <div className="flex flex-wrap gap-2">
                <Button variant="solid" icon={<ImagePlus size={15} />} disabled={working} onClick={() => fileRef.current?.click()}>
                  {images.length ? 'Add photos' : 'Choose photos'}
                </Button>
              </div>
              <p className="text-[11.5px] leading-snug text-neutral-500">
                Pick one or several (up to {room} more). Clear photos on a plain background work best; a PNG without a background is shown as a cut-out. Each is optimised to under 500 KB on this phone.
              </p>
            </div>
          ) : (
            <div className="admin-in grid gap-2">
              <Field label="Image address" hint="Starts with https:// and opens as the picture on its own (long-press an image, then Copy image address).">
                <TextInput
                  id="raffle-image-link"
                  inputMode="url"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="https://example.com/prize.jpg"
                  value={link}
                  onChange={(e) => setLink(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void importLink()
                    }
                  }}
                />
              </Field>
              <div className="flex flex-wrap gap-2">
                <Button variant="solid" disabled={working || !link.trim()} onClick={() => void importLink()}>
                  Import image
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {status.kind === 'working' && <p className="admin-fade text-[12.5px] font-semibold text-neutral-700">{status.text}</p>}
      {status.kind === 'done' && <Notice tone="success">{status.text}</Notice>}
      {status.kind === 'error' && <Notice tone="error">{status.text}</Notice>}

      {current && (
        <ImageAppearance
          key={`${current.url}-${sel}`}
          title={images.length > 1 ? `How photo ${sel + 1}${sel === 0 ? ' (cover)' : ''} looks` : undefined}
          url={current.url}
          kind={kind}
          hue={hue}
          value={current.style}
          onChange={setStyle}
        />
      )}
    </div>
  )
}
