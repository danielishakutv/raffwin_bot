import { describe, expect, it } from 'vitest'
import { naira, nairaPerRaff } from './hooks'

describe('admin money formats', () => {
  it('the price of one Raff keeps its kobo, as the player app shows it', () => {
    expect(nairaPerRaff(8.66)).toBe('₦8.66')
    expect(nairaPerRaff(10)).toBe('₦10.00')
    expect(nairaPerRaff(1234.5)).toBe('₦1,234.50')
  })
  it('whole sums still round to the naira', () => {
    expect(naira(8.66)).toBe('₦9')
  })
})
