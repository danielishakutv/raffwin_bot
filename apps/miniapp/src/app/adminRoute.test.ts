import { describe, expect, it } from 'vitest'
import { adminForwardTarget } from './adminRoute'

describe('adminForwardTarget (/admin on the player host)', () => {
  const host = 'https://super.raffwin.com.ng/'

  it('keeps a reset link and its token when forwarding', () => {
    expect(adminForwardTarget(host, '/admin/reset', 'abc_DEF-123')).toBe('https://super.raffwin.com.ng/reset#t=abc_DEF-123')
    expect(adminForwardTarget(host, '/admin/reset/', 'x')).toBe('https://super.raffwin.com.ng/reset#t=x')
  })

  it('goes to the admin home for anything else', () => {
    expect(adminForwardTarget(host, '/admin', null)).toBe('https://super.raffwin.com.ng/')
    expect(adminForwardTarget(host, '/admin/players', 'tok')).toBe('https://super.raffwin.com.ng/')
  })

  it('opens the reset page without a token when the link lost it (the page then says so)', () => {
    expect(adminForwardTarget(host, '/admin/reset', null)).toBe('https://super.raffwin.com.ng/reset')
  })
})
