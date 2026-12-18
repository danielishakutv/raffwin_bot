/**
 * Our references on the shared Paystack account: RAFF- and 32 upper-case hex
 * for every new order; rw_ and 32 lower-case hex for orders made before the
 * prefix changed (never made again, still ours). Anything else belongs to
 * another business on the shared account and must never be taken for ours.
 */
import { describe, expect, it } from 'vitest'
import { topupReferenceParam } from './topup'
import { LEGACY_TOPUP_REFERENCE_RE, TOPUP_REFERENCE_RE, isTopupReference, topupReferenceFrom } from './topup-math'

const HEX_UPPER = '0123456789ABCDEF'.repeat(2)
const HEX_LOWER = HEX_UPPER.toLowerCase()

const NOT_OURS = [
  `OTHER-${HEX_UPPER}`,
  'OTHER-1766000000-ABC',
  `WAL-${HEX_UPPER}`,
  `ip_${HEX_LOWER}`,
  'T123456789',
  // The new prefix only in capitals, the hex only upper-case
  `raff-${HEX_LOWER}`,
  `raff-${HEX_UPPER}`,
  `Raff-${HEX_UPPER}`,
  `RAFF-${HEX_LOWER}`,
  `RAFF_${HEX_UPPER}`,
  `RAFF${HEX_UPPER}`,
  // The legacy form only in lower case
  `rw_${HEX_UPPER}`,
  `RW_${HEX_LOWER}`,
  `rw-${HEX_LOWER}`,
  // Wrong lengths
  `RAFF-${HEX_UPPER.slice(1)}`,
  `RAFF-${HEX_UPPER}0`,
  `rw_${HEX_LOWER.slice(1)}`,
  `rw_${HEX_LOWER}0`,
  'RAFF-',
  'rw_',
  // Not hex, or padded
  `RAFF-${'G'.repeat(32)}`,
  ` RAFF-${HEX_UPPER}`,
  `RAFF-${HEX_UPPER}\n`,
  '',
]

describe('our top-up references', () => {
  it('accepts the new form RAFF-<32 upper-case hex>', () => {
    expect(isTopupReference(`RAFF-${HEX_UPPER}`)).toBe(true)
    expect(TOPUP_REFERENCE_RE.test(`RAFF-${HEX_UPPER}`)).toBe(true)
    expect(TOPUP_REFERENCE_RE.test(`rw_${HEX_LOWER}`)).toBe(false)
  })

  it('still accepts the legacy form rw_<32 lower-case hex>', () => {
    expect(isTopupReference(`rw_${HEX_LOWER}`)).toBe(true)
    expect(LEGACY_TOPUP_REFERENCE_RE.test(`rw_${HEX_LOWER}`)).toBe(true)
    expect(LEGACY_TOPUP_REFERENCE_RE.test(`RAFF-${HEX_UPPER}`)).toBe(false)
  })

  it('refuses every other business\'s reference, the wrong case and the wrong length', () => {
    for (const value of NOT_OURS) expect(isTopupReference(value), value).toBe(false)
    for (const value of [null, undefined, 42, {}, [`RAFF-${HEX_UPPER}`]]) expect(isTopupReference(value)).toBe(false)
  })

  it('the route parameter takes exactly the same two forms', () => {
    expect(topupReferenceParam.safeParse(`RAFF-${HEX_UPPER}`).success).toBe(true)
    expect(topupReferenceParam.safeParse(`rw_${HEX_LOWER}`).success).toBe(true)
    for (const value of NOT_OURS) expect(topupReferenceParam.safeParse(value).success, value).toBe(false)
  })

  it('reads a reference pasted in any case as the form it is stored in', () => {
    expect(topupReferenceFrom(`RAFF-${HEX_UPPER}`)).toBe(`RAFF-${HEX_UPPER}`)
    expect(topupReferenceFrom(`raff-${HEX_LOWER}`)).toBe(`RAFF-${HEX_UPPER}`)
    expect(topupReferenceFrom(`  Raff-${HEX_LOWER}  `)).toBe(`RAFF-${HEX_UPPER}`)
    expect(topupReferenceFrom(`rw_${HEX_LOWER}`)).toBe(`rw_${HEX_LOWER}`)
    expect(topupReferenceFrom(`RW_${HEX_UPPER}`)).toBe(`rw_${HEX_LOWER}`)
    for (const value of [`OTHER-${HEX_UPPER}`, `WAL-${HEX_UPPER}`, `ip_${HEX_LOWER}`, `RAFF-${HEX_UPPER.slice(1)}`, `rw_${HEX_LOWER}0`, `RAFF_${HEX_UPPER}`, 'hello']) {
      expect(topupReferenceFrom(value), value).toBeNull()
    }
  })
})
