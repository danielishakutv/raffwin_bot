// Renders design/og/og-card.html to public/og-image.png (1200 x 630) with a
// local Chrome or Edge in headless mode. Run from apps/miniapp:
//   node design/og/render.mjs
// The browser path can be given in CHROME_PATH. Nothing is downloaded.
import { execFileSync } from 'node:child_process'
import { existsSync, renameSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const card = join(here, 'og-card.html')
const out = resolve(here, '..', '..', 'public', 'og-image.png')

const candidates = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean)
const browser = candidates.find((path) => existsSync(path))
if (!browser) throw new Error('No Chrome or Edge found; set CHROME_PATH to one')

// An existing image is kept in design/og (never in public/, which ships) rather than overwritten
if (existsSync(out)) renameSync(out, join(here, `og-image.${new Date().toISOString().replace(/[:.]/g, '-')}.previous.png`))

execFileSync(browser, [
  '--headless=new',
  '--disable-gpu',
  '--hide-scrollbars',
  '--force-device-scale-factor=1',
  '--window-size=1200,630',
  // Wait for the fonts before the picture is taken
  '--virtual-time-budget=3000',
  `--screenshot=${out}`,
  pathToFileURL(card).href,
], { stdio: 'inherit' })

if (!existsSync(out)) throw new Error('The browser did not write the image')
console.log('wrote', out)
