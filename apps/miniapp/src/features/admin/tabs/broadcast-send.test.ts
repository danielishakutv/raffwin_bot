import { describe, expect, it } from 'vitest'
import type { AdminBroadcast } from '@raffwin/shared/admin-types'
import { findLostSend, testOutcome } from './broadcast-send'

function broadcast(over: Partial<AdminBroadcast>): AdminBroadcast {
  return {
    id: 'b1',
    kind: 'announcement',
    title: 'Big draw',
    text: 'Tonight at 8',
    openButton: true,
    audienceLabel: 'Everyone',
    channels: ['sms', 'email'],
    smsText: 'Tonight at 8',
    emailSubject: 'Big draw',
    claimLink: false,
    status: 'sending',
    total: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    pending: 0,
    createdBy: 'Ada',
    createdAt: '2026-12-18T10:00:00.000Z',
    finishedAt: null,
    ...over,
  }
}

const one = (r: 'sent' | 'failed' | 'skipped') => ({ total: 1, sent: r === 'sent' ? 1 : 0, failed: r === 'failed' ? 1 : 0, skipped: r === 'skipped' ? 1 : 0, pending: 0 })

describe('testOutcome', () => {
  it('a refused SMS reads as a failure with the provider reason, not as queued', () => {
    const b = broadcast({
      audienceLabel: 'Test: only to you. Termii did not accept the message: sender ID not approved. Email sent.',
      byChannel: { sms: one('failed'), email: one('sent') },
    })
    const out = testOutcome(b, ['sms', 'email'])
    expect(out.tone).toBe('error')
    expect(out.lines[0]).toMatch(/: failed$/)
    expect(out.lines[1]).toMatch(/: sent$/)
    expect(out.lines[2]).toBe('Termii did not accept the message: sender ID not approved. Email sent.')
  })

  it('everything sent reads as success', () => {
    const out = testOutcome(broadcast({ audienceLabel: 'Test: only to you. Text message sent.', byChannel: { sms: one('sent') } }), ['sms'])
    expect(out.tone).toBe('success')
  })

  it('a skipped channel is not called a success', () => {
    const out = testOutcome(broadcast({ audienceLabel: 'Test: only to you. In your inbox. No email to send it to.', byChannel: { inapp: one('sent'), email: one('skipped') } }), ['inapp', 'email'])
    expect(out.tone).toBe('info')
    expect(out.lines[1]).toMatch(/: not sent$/)
  })
})

describe('findLostSend', () => {
  const pressedAt = Date.parse('2026-12-18T10:00:05.000Z')
  const sent = { title: 'Big draw', text: 'Tonight at 8', channels: ['email', 'sms'] as const }

  it('finds the announcement the server created although the answer was lost', () => {
    expect(findLostSend([broadcast({})], sent, 'Ada', pressedAt)?.id).toBe('b1')
  })

  it('ignores older ones, other admins, other texts and other channels', () => {
    expect(findLostSend([broadcast({ createdAt: '2026-12-18T09:00:00.000Z' })], sent, 'Ada', pressedAt)).toBeNull()
    expect(findLostSend([broadcast({ createdBy: 'Bayo' })], sent, 'Ada', pressedAt)).toBeNull()
    expect(findLostSend([broadcast({ text: 'Tomorrow' })], sent, 'Ada', pressedAt)).toBeNull()
    expect(findLostSend([broadcast({ channels: ['sms'] })], sent, 'Ada', pressedAt)).toBeNull()
  })
})
