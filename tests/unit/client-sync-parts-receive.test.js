import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../../src/services/api', () => ({
  apiService: {
    clientSynchronize: vi.fn(),
  },
}))

vi.mock('../../src/services/crypto', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    encryptJWE: vi.fn(async (bytes) => 'enc:' + new TextDecoder().decode(bytes)),
    decryptJWE: vi.fn(async (token) => new TextEncoder().encode(String(token).replace(/^enc:/, ''))),
  }
})

import { useIdentityStore } from '../../src/stores/identity'
import {
  applyOwnContainerEntries,
  getClientId,
  resetClientSync,
  setSyncEnabled,
  splitClientSyncOp,
  takeClientContainerAcks,
  CLIENT_CONTAINER_PREFIX,
} from '../../src/services/clientSync'

function entry(id, obj) {
  return { id, payload: 'enc:' + JSON.stringify(obj) }
}

describe('client sync part reassembly (#391)', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('fm_policy_params', JSON.stringify({ max_message_size: '1048576' }))
    setActivePinia(createPinia())
    resetClientSync()
    vi.clearAllMocks()
    const identity = useIdentityStore()
    identity.x25519PublicKey = new Uint8Array([1])
    identity.x25519PrivateKey = new Uint8Array([2])
  })

  it('keeps incomplete parts unacked and returns the op after the last part', async () => {
    setSyncEnabled(true)
    const me = getClientId()
    const container = CLIENT_CONTAINER_PREFIX + me
    const op = {
      op: 'message',
      message: { message_id: 'm1', data: 'Привет '.repeat(1000) },
    }
    const parts = splitClientSyncOp(op, 256)
    const first = parts.slice(0, -1).map((part, index) => entry(index + 1, part))
    const last = entry(parts.length, parts[parts.length - 1])

    expect(await applyOwnContainerEntries(container, first)).toEqual([])
    expect(takeClientContainerAcks()).toEqual([])

    expect(await applyOwnContainerEntries(container, [last])).toEqual([op])
    expect(takeClientContainerAcks()).toEqual([
      { name: container, ids: parts.map((_, index) => index + 1) },
    ])
  })
})
