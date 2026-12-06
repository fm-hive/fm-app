import { describe, it, expect, beforeEach } from 'vitest'
import { policyMaxMessageSize, splitClientSyncOp, joinPartOps } from '../../src/services/clientSync'

describe('client sync payload parts (#391)', () => {
  beforeEach(() => localStorage.clear())

  it('keeps a small operation as is', () => {
    const op = { op: 'message', message: { message_id: 'm1', data: 'hello' } }
    expect(splitClientSyncOp(op, 1024)).toEqual([op])
  })

  it('reads max_message_size from the network policy', async () => {
    localStorage.setItem('fm_policy_params', JSON.stringify({ max_message_size: '32768' }))
    expect(await policyMaxMessageSize()).toBe(32768)
  })

  it('splits a large operation into UTF-8-safe parts and joins it back', () => {
    const op = {
      op: 'refillChunk',
      requestId: 'r1',
      from: 'other',
      entries: [{
        store: 'echo_General',
        message: { message_id: 'm1', data: 'Привет '.repeat(800) },
      }],
    }

    const parts = splitClientSyncOp(op, 512)

    expect(parts.length).toBeGreaterThan(1)
    expect(parts.every(part => part.op === 'part')).toBe(true)
    expect(parts.map(part => part.index)).toEqual(parts.map((_, index) => index))
    expect(joinPartOps(parts)).toEqual(op)
  })

  it('does not reassemble an incomplete transfer', () => {
    const parts = splitClientSyncOp({ op: 'message', message: { data: 'x'.repeat(2000) } }, 256)
    expect(joinPartOps(parts.slice(0, -1))).toBeNull()
  })
})
