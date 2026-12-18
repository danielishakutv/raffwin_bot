import { afterEach, describe, expect, it, vi } from 'vitest'
import { newKey } from './ids'

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('newKey', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses randomUUID where the browser has it', () => {
    expect(newKey()).toMatch(UUID_V4)
  })

  it('still makes a version 4 UUID where randomUUID is missing (http page, Safari before 15.4)', () => {
    const real = globalThis.crypto
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) })
    const a = newKey()
    const b = newKey()
    expect(a).toMatch(UUID_V4)
    expect(b).not.toBe(a)
  })
})
