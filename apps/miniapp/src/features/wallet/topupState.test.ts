/**
 * The payment last started on this device, which the "payment done" screen
 * falls back to when Paystack returns without a reference. New orders are
 * RAFF-<32 upper-case hex>; one started before the prefix changed is
 * rw_<32 lower-case hex> and must still be resumed. Anything else is dropped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/api/topup', () => ({ getTopupOptions: vi.fn() }))
vi.mock('@/store/useAppStore', () => ({ useAppStore: vi.fn() }))

class MemStorage {
  private m = new Map<string, string>()
  getItem(k: string) {
    return this.m.has(k) ? (this.m.get(k) as string) : null
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v))
  }
  removeItem(k: string) {
    this.m.delete(k)
  }
  clear() {
    this.m.clear()
  }
}

const HEX_UPPER = '0123456789ABCDEF'.repeat(2)
const HEX_LOWER = HEX_UPPER.toLowerCase()
const KEY = 'raffwin.topup.pending'

let storage: MemStorage

beforeEach(() => {
  storage = new MemStorage()
  vi.stubGlobal('localStorage', storage)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the payment started on this device', () => {
  it('resumes a RAFF- payment and a legacy rw_ payment', async () => {
    const { forgetPendingTopup, readPendingTopup, rememberPendingTopup } = await import('./topupState')
    for (const reference of [`RAFF-${HEX_UPPER}`, `rw_${HEX_LOWER}`]) {
      rememberPendingTopup({ reference, naira: 1000, raffs: 20, returnTo: '/raffles/abc', startedAt: Date.now() })
      expect(readPendingTopup(), reference).toMatchObject({ reference, naira: 1000, raffs: 20, returnTo: '/raffles/abc' })
      forgetPendingTopup(reference)
      expect(storage.getItem(KEY), reference).toBeNull()
    }
  })

  it('drops a remembered payment whose reference is not one of ours', async () => {
    const { readPendingTopup } = await import('./topupState')
    for (const reference of [`OTHER-${HEX_UPPER}`, `WAL-${HEX_UPPER}`, `ip_${HEX_LOWER}`, `raff-${HEX_LOWER}`, `RAFF-${HEX_LOWER}`, `RAFF-${HEX_UPPER.slice(1)}`, `rw_${HEX_UPPER}`]) {
      storage.setItem(KEY, JSON.stringify({ reference, naira: 1000, raffs: 20, returnTo: null, startedAt: Date.now() }))
      expect(readPendingTopup(), reference).toBeNull()
      expect(storage.getItem(KEY), reference).toBeNull()
    }
  })
})
