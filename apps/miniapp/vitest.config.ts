import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

/**
 * Unit tests for the client's pure logic (address parsing, token expiry, ids).
 * Kept apart from vite.config.ts so a test run never loads the PWA and font
 * plugins, which only make sense for a real build.
 */
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
