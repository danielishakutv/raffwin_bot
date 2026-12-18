/**
 * A QR code drawn here in the browser (spec 5.5: "generate the QR locally, no
 * network"). The otpauth:// address holds the authenticator secret, so it must
 * never be sent to a QR service or any other address.
 */
import { useMemo } from 'react'
import qrcode from 'qrcode-generator'
import { cn } from '@/components/ui/cn'

export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
  const drawn = useMemo(() => {
    try {
      // Level M: still reads with a smudge or glare on the screen, and an otpauth address fits easily
      const qr = qrcode(0, 'M')
      qr.addData(value)
      qr.make()
      const n = qr.getModuleCount()
      let d = ''
      for (let row = 0; row < n; row++) {
        for (let col = 0; col < n; col++) if (qr.isDark(row, col)) d += `M${col},${row}h1v1h-1z`
      }
      return { n, d, error: null }
    } catch (error) {
      // Too long for a QR code: the secret is shown as text beside it, so the admin can still type it in
      console.warn('[admin] could not draw the QR code', error)
      return { n: 0, d: '', error: 'The QR code could not be drawn. Type the key below into the app instead.' }
    }
  }, [value])

  if (drawn.error) return <p className="text-[12.5px] font-semibold">{drawn.error}</p>
  // A quiet zone of 4 modules all round, as scanners expect
  const size = drawn.n + 8
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`-4 -4 ${size} ${size}`}
      shapeRendering="crispEdges"
      className={cn('block h-auto w-full max-w-[220px] rounded-lg border border-black/15 bg-white', className)}
    >
      <rect x={-4} y={-4} width={size} height={size} fill="#fff" />
      <path d={drawn.d} fill="#000" />
    </svg>
  )
}
