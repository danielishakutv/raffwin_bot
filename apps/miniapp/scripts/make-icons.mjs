#!/usr/bin/env node
/**
 * Draws the app icons from the logo mark (public/favicon.svg, the same drawing
 * as LogoMark in src/components/ui/Logo.tsx) and writes them to public/:
 *
 *   icons/icon-192.png           any purpose, transparent corners
 *   icons/icon-512.png           any purpose, transparent corners
 *   icons/icon-maskable-512.png  full-bleed ink background, the mark inside the safe circle
 *   apple-touch-icon.png         180 x 180, full-bleed gradient (iOS rounds the corners itself)
 *
 * No dependencies: the mark is three simple shapes, drawn here as distance
 * functions with 4 x 4 supersampling, and the PNG is written with node:zlib.
 * The shapes are copied from favicon.svg; the script checks that the file
 * still holds the same drawing and stops if it changed, so the icons can never
 * silently drift from the mark.
 *
 * Usage: pnpm --filter @raffwin/miniapp icons   (then commit the PNGs)
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const publicDir = join(root, 'public')

/* The mark, in its 64 x 64 viewBox --------------------------------------------- */

const MARK = {
  // <rect x="4" y="4" width="56" height="56" rx="16" fill="url(#g)"/>, gradient #6b2cf5 -> #f2358d corner to corner
  tile: { x: 4, y: 4, w: 56, h: 56, r: 16, from: [0x6b, 0x2c, 0xf5], to: [0xf2, 0x35, 0x8d] },
  // The ticket path: a 34 x 22 rounded rectangle (corners 3) at (15, 24) with a notch of radius 4 halfway down each side
  ticket: { x: 15, y: 24, w: 34, h: 22, r: 3, notchR: 4, notchY: 35, color: [0xff, 0xd4, 0x3b] },
  // <circle cx="32" cy="35" r="4" fill="#140c33"/>
  dot: { cx: 32, cy: 35, r: 4, color: [0x14, 0x0c, 0x33] },
}
const INK = [0x14, 0x0c, 0x33]
const SOURCE_SHAPES = [
  '<rect x="4" y="4" width="56" height="56" rx="16" fill="url(#g)"/>',
  '<path d="M18 24h28a3 3 0 0 1 3 3v4a4 4 0 0 0 0 8v4a3 3 0 0 1-3 3H18a3 3 0 0 1-3-3v-4a4 4 0 0 0 0-8v-4a3 3 0 0 1 3-3z" fill="#ffd43b"/>',
  '<circle cx="32" cy="35" r="4" fill="#140c33"/>',
  '<stop offset="0" stop-color="#6b2cf5"/>',
  '<stop offset="1" stop-color="#f2358d"/>',
]

const svg = readFileSync(join(publicDir, 'favicon.svg'), 'utf8')
const changed = SOURCE_SHAPES.filter((shape) => !svg.includes(shape))
if (changed.length) {
  console.error(`public/favicon.svg no longer holds the drawing this script copies:\n  ${changed.join('\n  ')}\nUpdate MARK in scripts/make-icons.mjs to the new drawing, then run it again.`)
  process.exit(1)
}

/* Shapes as signed distances (negative inside) ------------------------------------ */

function roundedRect(px, py, x, y, w, h, r) {
  const qx = Math.abs(px - (x + w / 2)) - (w / 2 - r)
  const qy = Math.abs(py - (y + h / 2)) - (h / 2 - r)
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
}
const circle = (px, py, cx, cy, r) => Math.hypot(px - cx, py - cy) - r

function insideTicket(px, py) {
  const t = MARK.ticket
  if (roundedRect(px, py, t.x, t.y, t.w, t.h, t.r) > 0) return false
  // The two notches are cut out of the sides
  return circle(px, py, t.x, t.notchY, t.notchR) > 0 && circle(px, py, t.x + t.w, t.notchY, t.notchR) > 0
}

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t)

/** The colour at a point of the mark, or null for transparent. fullTile: the gradient fills everything */
function colourAt(px, py, fullTile) {
  const { tile, dot } = MARK
  if (circle(px, py, dot.cx, dot.cy, dot.r) <= 0) return dot.color
  if (insideTicket(px, py)) return MARK.ticket.color
  if (fullTile || roundedRect(px, py, tile.x, tile.y, tile.w, tile.h, tile.r) <= 0) {
    // objectBoundingBox gradient from the tile's top-left to its bottom-right
    const t = Math.min(1, Math.max(0, (px - tile.x + (py - tile.y)) / (tile.w + tile.h)))
    return mix(tile.from, tile.to, t)
  }
  return null
}

/**
 * Renders size x size RGBA. `view` is the part of the 64-unit mark mapped onto
 * the canvas ({ x, y, size } in mark units); `background` fills what the mark leaves.
 */
function render(size, { view, background = null, fullTile = false }) {
  const SS = 4
  const out = Buffer.alloc(size * size * 4)
  const scale = view.size / size
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = view.x + (x + (sx + 0.5) / SS) * scale
          const py = view.y + (y + (sy + 0.5) / SS) * scale
          const c = colourAt(px, py, fullTile) ?? background
          if (!c) continue
          r += c[0]
          g += c[1]
          b += c[2]
          a += 1
        }
      }
      const i = (y * size + x) * 4
      // Average of the covered samples (straight alpha), coverage as alpha
      out[i] = a ? Math.round(r / a) : 0
      out[i + 1] = a ? Math.round(g / a) : 0
      out[i + 2] = a ? Math.round(b / a) : 0
      out[i + 3] = Math.round((a / (SS * SS)) * 255)
    }
  }
  return out
}

/* PNG ----------------------------------------------------------------------------- */

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
function png(size, rgba) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8 // bit depth
  header[9] = 6 // RGBA
  // Each row starts with filter type 0 (none)
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/* The icons ----------------------------------------------------------------------- */

// The whole 64-unit mark, as the favicon shows it
const WHOLE = { x: 0, y: 0, size: 64 }
// Maskable: the mark at 70% of the canvas, so its rounded corners stay inside the 80% safe circle
const MASKABLE = { x: 32 - 64 / 0.7 / 2, y: 32 - 64 / 0.7 / 2, size: 64 / 0.7 }
// Apple: the tile itself fills the canvas (iOS rounds the corners)
const TILE = { x: 4, y: 4, size: 56 }

const icons = [
  { file: 'icons/icon-192.png', size: 192, opts: { view: WHOLE } },
  { file: 'icons/icon-512.png', size: 512, opts: { view: WHOLE } },
  { file: 'icons/icon-maskable-512.png', size: 512, opts: { view: MASKABLE, background: INK } },
  { file: 'apple-touch-icon.png', size: 180, opts: { view: TILE, fullTile: true } },
]

for (const icon of icons) {
  const path = join(publicDir, icon.file)
  mkdirSync(dirname(path), { recursive: true })
  const data = png(icon.size, render(icon.size, icon.opts))
  writeFileSync(path, data)
  console.log(`${icon.file}  ${icon.size}x${icon.size}  ${(data.length / 1024).toFixed(1)} KB`)
}
