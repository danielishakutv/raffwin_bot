import { defineConfig, loadEnv, type Plugin, type Rollup } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Short git SHA for the version label, or null outside a git checkout. */
function gitSha(): string | null {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  } catch {
    return null
  }
}

/** The page background and the browser chrome colour (tokens.css --color-ink) */
const INK = '#140c33'

/**
 * Preloads the two latin fonts (docs/WEB-APP-SPEC.md 8.5.2), so the first
 * paint's text does not swap once the stylesheet has asked for them. Their
 * file names carry a content hash, so the links are written after the bundle
 * exists. Fails the build if it cannot find exactly those two files.
 */
function preloadLatinFonts(base: string): Plugin {
  return {
    name: 'raffwin-preload-latin-fonts',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(_html, ctx) {
        const fonts = Object.keys(ctx.bundle ?? {}).filter((file) => /(?:^|\/)(?:bricolage-grotesque|manrope)-latin-(?!ext-)[\w-]+\.woff2$/.test(file))
        if (fonts.length !== 2) throw new Error(`Expected the two latin woff2 fonts in the bundle, found ${fonts.length}: ${fonts.join(', ')}`)
        return fonts.map((file) => ({
          tag: 'link',
          attrs: { rel: 'preload', as: 'font', type: 'font/woff2', href: `${base}${file}`, crossorigin: '' },
          injectTo: 'head' as const,
        }))
      },
    },
  }
}

/** Vendor code in its own long-cached chunks; framer-motion apart, because the first paint must not need it */
function vendorChunk(id: string): string | undefined {
  const path = id.replace(/\\/g, '/')
  if (!path.includes('/node_modules/')) return undefined
  if (/\/node_modules\/(?:react|react-dom|scheduler|react-router|react-router-dom|cookie|set-cookie-parser)\//.test(path)) return 'react'
  if (/\/node_modules\/(?:framer-motion|motion-dom|motion-utils)\//.test(path)) return 'framer'
  return undefined
}

const isAdminModule = (id: string | null) => !!id && id.replace(/\\/g, '/').includes('/src/features/admin/')

/**
 * The admin's code, left out of the service worker's precache (spec 8.5.2):
 * every chunk the player app can reach without going through a lazy import of
 * an admin module is kept; the rest (the admin, and what only the admin uses)
 * is listed here once the bundle exists, and fetched on demand instead. A
 * module the player app also imports (for example the admin session that
 * Profile reads) stays reachable, so it stays precached.
 */
function adminOnlyChunks(found: Set<string>): Plugin {
  return {
    name: 'raffwin-admin-only-chunks',
    apply: 'build',
    generateBundle(_options, bundle: Rollup.OutputBundle) {
      found.clear()
      const reachable = new Set<string>()
      const visit = (file: string) => {
        const chunk = bundle[file]
        if (!chunk || chunk.type !== 'chunk' || reachable.has(file)) return
        reachable.add(file)
        chunk.imports.forEach(visit)
        for (const lazyFile of chunk.dynamicImports) {
          const target = bundle[lazyFile]
          // Opening the admin is the one door the player app never walks through
          if (target?.type === 'chunk' && isAdminModule(target.facadeModuleId)) continue
          visit(lazyFile)
        }
      }
      for (const [file, chunk] of Object.entries(bundle)) if (chunk.type === 'chunk' && chunk.isEntry) visit(file)
      for (const [file, chunk] of Object.entries(bundle)) if (chunk.type === 'chunk' && !reachable.has(file)) found.add(file)
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
    version: string
  }
  const sha = gitSha()
  // The version shown in the UI comes from package.json (the release source of
  // truth) unless VITE_APP_VERSION is explicitly set for the build.
  const version = env.VITE_APP_VERSION?.trim() || `${pkg.version}${sha ? `+${sha}` : ''}`

  // Every host serves the app at its root; the setting stays for a build that must live under a path
  const base = env.VITE_BASE_PATH?.trim() || '/'
  // Filled while bundling, read when the service worker's precache list is made
  const adminFiles = new Set<string>()

  return {
    base,
    plugins: [
      react(),
      tailwindcss(),
      preloadLatinFonts(base),
      adminOnlyChunks(adminFiles),
      // The installable app (docs/WEB-APP-SPEC.md 5.2): a generated service worker and the web manifest
      VitePWA({
        strategies: 'generateSW',
        // A new version waits for the player's "Refresh" (components/pwa/UpdateToast.tsx)
        registerType: 'prompt',
        // Registered by services/pwa.ts after the first paint, not by an injected script
        injectRegister: false,
        includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
        manifest: {
          id: base,
          name: 'Raffle Win',
          short_name: 'Raffle Win',
          description: 'Enter raffles with Raffs. Win real prizes.',
          lang: 'en',
          dir: 'ltr',
          display: 'standalone',
          start_url: `${base}?source=pwa`,
          scope: base,
          theme_color: INK,
          background_color: INK,
          icons: [
            { src: `${base}icons/icon-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
            { src: `${base}icons/icon-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
            { src: `${base}icons/icon-maskable-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        },
        workbox: {
          // The shell, every hashed script and stylesheet, the fonts and the icons
          globPatterns: ['**/*.{js,css,html,woff2,svg,png,webmanifest}'],
          // The link preview image is for apps that show a shared link, never needed by a player's phone
          globIgnores: ['og-image.png'],
          // The admin is fetched when opened, never precached for every player
          manifestTransforms: [
            (entries) => {
              if (adminFiles.size === 0) return { manifest: entries, warnings: ['No admin-only chunks were found; the admin is precached.'] }
              return { manifest: entries.filter((entry) => !adminFiles.has(entry.url)), warnings: [] }
            },
          ],
          navigateFallback: `${base}index.html`,
          // The API is never answered from the shell; the admin always loads fresh from the network
          navigateFallbackDenylist: [/^\/api\//, /^\/admin(?:\/|$)/],
          cleanupOutdatedCaches: true,
          runtimeCaching: [
            {
              // Raffle photos: content-addressed, so a cached copy is always right
              urlPattern: /\/api\/v1\/media\//,
              handler: 'CacheFirst',
              options: {
                cacheName: 'raffwin-media',
                expiration: { maxEntries: 200, maxAgeSeconds: 30 * 24 * 60 * 60 },
                cacheableResponse: { statuses: [200] },
              },
            },
            // Everything else under /api: live data, never from a cache
            { urlPattern: /\/api\//, handler: 'NetworkOnly' },
          ],
        },
        devOptions: { enabled: false },
      }),
    ],
    resolve: {
      alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    define: {
      'import.meta.env.VITE_APP_VERSION': JSON.stringify(version),
    },
    server: {
      port: 5173,
      host: true,
      // Development talks to a local API (pnpm dev:api, port 3100) on the same origin, as the live hosts do.
      // RAFFWIN_DEV_API points it elsewhere when 3100 is taken (dev server only; nothing reaches the bundle).
      proxy: {
        '/api': {
          target: process.env.RAFFWIN_DEV_API || 'http://127.0.0.1:3100',
          changeOrigin: false,
          rewrite: (path) => path.replace(/^\/api/, ''),
        },
      },
    },
    build: {
      target: 'es2020',
      sourcemap: mode !== 'production',
      rollupOptions: {
        output: {
          manualChunks: vendorChunk,
        },
      },
    },
  }
})
