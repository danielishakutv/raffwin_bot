import { describe, expect, it } from 'vitest'
import type { PublicRaffle } from '@raffwin/shared'
import { splitPublic } from './publicRaffles'

const raffle = (id: string, deadline: string, drawnAt: string | null) => ({ id, deadline, drawnAt }) as unknown as PublicRaffle

describe('splitPublic', () => {
  it('never lists a drawn raffle among the open ones, and keeps every raffle', () => {
    const list = [
      raffle('drawn-old', '2026-12-10T20:00:00Z', '2026-12-10T20:00:01Z'),
      raffle('open-late', '2026-12-25T17:00:00Z', null),
      raffle('drawn-new', '2026-12-13T20:00:00Z', '2026-12-13T20:00:01Z'),
      raffle('open-soon', '2026-12-20T17:00:00Z', null),
    ]
    const { live, drawn } = splitPublic(list)
    expect(live.map((r) => r.id)).toEqual(['open-soon', 'open-late'])
    expect(drawn.map((r) => r.id)).toEqual(['drawn-new', 'drawn-old'])
  })

  it('leaves the list it was given untouched', () => {
    const list = [raffle('b', '2026-12-25T17:00:00Z', null), raffle('a', '2026-12-20T17:00:00Z', null)]
    splitPublic(list)
    expect(list.map((r) => r.id)).toEqual(['b', 'a'])
  })

  it('answers two empty lists for no raffles', () => {
    expect(splitPublic([])).toEqual({ live: [], drawn: [] })
  })
})
