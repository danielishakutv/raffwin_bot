import { AnimatePresence, motion, useDragControls } from 'framer-motion'
import { X } from 'lucide-react'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { cn } from './cn'
import { haptics } from '@/services/haptics'
import { liteMotion } from '@/services/perf'
import { sound } from '@/services/sound'

/** What Tab can land on inside the sheet */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

interface SheetProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  children: ReactNode
  /** Tailwind max-height class for the panel. Defaults to 92dvh */
  heightClass?: string
  className?: string
}

/**
 * Bottom sheet. Slides up with a springy bounce, drags down to dismiss from
 * the handle, scrolls inside, and respects the phone's safe area (notch and home bar).
 */
export function Sheet({ open, onClose, title, children, heightClass = 'max-h-[92dvh]', className }: SheetProps) {
  const controls = useDragControls()
  const titleId = useId()
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      // Keyboard focus stays inside the open sheet (WCAG 2.4.3): Tab past the last control wraps to the first
      if (e.key === 'Tab' && panel.current) {
        const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null)
        if (items.length === 0) return
        const first = items[0]
        const last = items[items.length - 1]
        if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // Focus moves into the sheet when it opens (unless a field inside took it already) and back to what opened it on close
  useEffect(() => {
    if (!open) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frame = window.requestAnimationFrame(() => {
      if (panel.current && !panel.current.contains(document.activeElement)) panel.current.focus({ preventScroll: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (opener && document.contains(opener)) opener.focus({ preventScroll: true })
    }
  }, [open])

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50 flex items-end justify-center" role="dialog" aria-modal="true" aria-labelledby={title ? titleId : undefined}>
          <motion.button
            type="button"
            aria-label="Close"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            onClick={onClose}
            // On phones a full-screen blur over a page that keeps animating is redrawn every frame (twice
            // when the enter sheet opens over the detail sheet); a darker plain backdrop costs nothing
            className={cn('absolute inset-0', liteMotion ? 'bg-ink/85' : 'bg-ink/70 backdrop-blur-sm')}
          />
          <motion.div
            ref={panel}
            tabIndex={-1}
            drag="y"
            dragControls={controls}
            dragListener={false}
            dragConstraints={{ top: 0, bottom: 0 }}
            dragElastic={{ top: 0, bottom: 0.7 }}
            onDragEnd={(_, info) => {
              if (info.offset.y > 110 || info.velocity.y > 700) {
                sound.play('whoosh')
                onClose()
              }
            }}
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%', transition: { type: 'tween', duration: 0.22, ease: [0.4, 0, 1, 1] } }}
            transition={{ type: 'spring', stiffness: 380, damping: 30, mass: 0.9 }}
            className={cn(
              'relative flex w-full max-w-[520px] flex-col rounded-t-[28px] bg-ink-2 shadow-float outline-none',
              'border-t border-white/10',
              heightClass,
              className,
            )}
            style={{ paddingBottom: 'var(--safe-bottom)' }}
          >
            <div
              onPointerDown={(e) => {
                haptics.select()
                controls.start(e)
              }}
              className="flex cursor-grab touch-none flex-col items-center pt-3 pb-1 active:cursor-grabbing"
            >
              <span className="h-1.5 w-12 rounded-pill bg-white/25" />
            </div>
            <div className="flex items-center justify-between px-5 pb-2 pt-1">
                <div id={titleId} className="font-display text-lg font-bold">{title}</div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close"
                  className="tap -mr-2 flex items-center justify-center rounded-full text-mist hover:text-cloud"
                >
                  <X size={22} />
                </button>
              </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-6">{children}</div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )
}
