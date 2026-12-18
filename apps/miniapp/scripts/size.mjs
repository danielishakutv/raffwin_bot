#!/usr/bin/env node
/**
 * The first-paint budget (docs/WEB-APP-SPEC.md 8.5.2): the JavaScript a
 * browser must download before it can paint / is at most 150 KB gzip.
 *
 * "Needed for the first paint" is what dist/index.html loads up front: the
 * entry module and every modulepreload (the entry's static imports). Screens
 * loaded on demand are not counted. The script also fails if that set holds
 * framer-motion, the sound engine or the live draw show, which the landing and
 * sign-in screens must never pull in.
 *
 * Usage: pnpm --filter @raffwin/miniapp build && pnpm --filter @raffwin/miniapp size
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const BUDGET_BYTES = 150 * 1024

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const indexPath = join(dist, 'index.html')
if (!existsSync(indexPath)) {
  console.error('dist/index.html is missing. Build first: pnpm --filter @raffwin/miniapp build')
  process.exit(1)
}
const html = readFileSync(indexPath, 'utf8')

// <script type="module" ... src="/assets/index-xxx.js"> and <link rel="modulepreload" ... href="/assets/react-xxx.js">
const scripts = [...html.matchAll(/<script\b[^>]*type="module"[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1])
const preloads = [...html.matchAll(/<link\b[^>]*rel="modulepreload"[^>]*\bhref="([^"]+)"/g)].map((m) => m[1])
const files = [...new Set([...scripts, ...preloads])]
if (scripts.length === 0) {
  console.error('dist/index.html has no module script; is this a Vite build?')
  process.exit(1)
}

/** Strings that only appear in code the first paint must not carry */
const FORBIDDEN = [
  // The vendor chunk vite.config.ts names "framer", or framer-motion's own attribute name anywhere
  { what: 'framer-motion', test: (name, code) => /(?:^|\/)framer-[\w-]+\.js$/.test(name) || code.includes('framerAppearId') },
  // Web Audio synthesis only happens in soundEngine.ts
  { what: 'the sound engine', test: (_name, code) => code.includes('createOscillator') },
  // LiveDrawShow covers the page with html[data-draw-show] (a bare "drawShow" also appears in lazy-chunk file names)
  { what: 'the live draw show', test: (_name, code) => code.includes('dataset.drawShow') },
]

let total = 0
const problems = []
const rows = files.map((url) => {
  const rel = url.replace(/^\/+/, '').replace(/^.*?assets\//, 'assets/')
  const code = readFileSync(join(dist, rel))
  const gz = gzipSync(code, { level: 9 }).length
  total += gz
  const text = code.toString('utf8')
  for (const f of FORBIDDEN) if (f.test(rel, text)) problems.push(`${rel} carries ${f.what}`)
  return { file: rel, raw: code.length, gzip: gz }
})

const kb = (n) => `${(n / 1024).toFixed(1)} KB`
console.log('JavaScript for the first paint of /:')
for (const r of rows.sort((a, b) => b.gzip - a.gzip)) console.log(`  ${r.file.padEnd(48)} ${kb(r.raw).padStart(10)} raw  ${kb(r.gzip).padStart(9)} gzip`)
console.log(`  ${'total'.padEnd(48)} ${''.padStart(14)} ${kb(total).padStart(9)} gzip (budget ${kb(BUDGET_BYTES)})`)

const css = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*\bhref="([^"]+)"/g)].map((m) => m[1].replace(/^.*?assets\//, 'assets/'))
for (const file of css) console.log(`  (stylesheet, not counted) ${file} ${kb(gzipSync(readFileSync(join(dist, file)), { level: 9 }).length)} gzip`)

if (total > BUDGET_BYTES) problems.push(`the first paint needs ${kb(total)} gzip of JavaScript, over the ${kb(BUDGET_BYTES)} budget`)
if (problems.length) {
  console.error(`\nSize check failed:\n  ${problems.join('\n  ')}`)
  process.exit(1)
}
console.log('\nSize check passed.')
