import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../../src/services/api', () => ({
  apiService: {
    clientSynchronize: vi.fn(async () => ({ id: 1 })),
  },
}))

import { apiService } from '../../src/services/api'
import { useIdentityStore } from '../../src/stores/identity'
import {
  decryptJWE,
  ed25519PrivateKeyToX25519,
  ed25519PublicKeyToX25519,
  encryptJWE,
  generateKeyPair,
} from '../../src/services/crypto'
import {
  joinPartOps,
  resetClientSync,
  setSyncEnabled,
  flushClientAppends,
} from '../../src/services/clientSync'

const MAX_MESSAGE_SIZE = 1024 * 1024
const CONTAINER = 'outbound_client_other'

async function setupIdentity() {
  const kp = await generateKeyPair()
  const identity = useIdentityStore()
  identity.x25519PublicKey = ed25519PublicKeyToX25519(kp.publicKey)
  identity.x25519PrivateKey = ed25519PrivateKeyToX25519(kp.privateKey)
  return identity
}

function appendedEntries() {
  return apiService.clientSynchronize.mock.calls
    .filter(call => call[0]?.action === 'append')
    .flatMap(call => call[0].entries || [])
}

async function decryptOp(payload, identity) {
  const plaintext = await decryptJWE(payload, identity.x25519PrivateKey)
  return JSON.parse(new TextDecoder().decode(plaintext))
}

describe('client sync legacy append queue (#391)', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('fm_policy_params', JSON.stringify({ max_message_size: String(MAX_MESSAGE_SIZE) }))
    setActivePinia(createPinia())
    resetClientSync()
    vi.clearAllMocks()
  })

  it('re-splits a legacy encrypted payload below the policy limit', async () => {
    const identity = await setupIdentity()
    const op = {
      op: 'message',
      message: { message_id: 'legacy-1', data: 'x'.repeat(2 * MAX_MESSAGE_SIZE) },
    }
    const encrypted = await encryptJWE(
      new TextEncoder().encode(JSON.stringify(op)),
      identity.x25519PublicKey,
    )
    expect(encrypted.length).toBeGreaterThan(MAX_MESSAGE_SIZE)
    // Version 1 queue: a bare array of already-encrypted payloads.
    localStorage.setItem('fm_client_sync_appends', JSON.stringify([
      { name: CONTAINER, payload: encrypted },
    ]))

    setSyncEnabled(true)
    expect(await flushClientAppends()).toBeGreaterThan(1)

    const entries = appendedEntries()
    expect(entries.length).toBeGreaterThan(1)
    for (const entry of entries) {
      expect(entry.name).toBe(CONTAINER)
      expect(entry.payload.length).toBeLessThanOrEqual(MAX_MESSAGE_SIZE)
    }

    const parts = []
    for (const entry of entries) parts.push(await decryptOp(entry.payload, identity))
    expect(parts.every(part => part.op === 'part')).toBe(true)
    expect(joinPartOps(parts)).toEqual(op)
    // The queue is persisted in the current format and is empty after a send.
    expect(JSON.parse(localStorage.getItem('fm_client_sync_appends'))).toEqual({
      version: 2,
      entries: [],
    })
  })

  it('waits for the policy instead of sending an unsplit legacy payload', async () => {
    const identity = await setupIdentity()
    localStorage.removeItem('fm_policy_params')
    const op = { op: 'message', message: { message_id: 'legacy-2', data: 'y'.repeat(2048) } }
    const encrypted = await encryptJWE(
      new TextEncoder().encode(JSON.stringify(op)),
      identity.x25519PublicKey,
    )
    localStorage.setItem('fm_client_sync_appends', JSON.stringify([
      { name: CONTAINER, payload: encrypted },
    ]))

    setSyncEnabled(true)
    expect(await flushClientAppends()).toBe(0)
    expect(appendedEntries()).toHaveLength(0)
    const stored = JSON.parse(localStorage.getItem('fm_client_sync_appends'))
    const entries = Array.isArray(stored) ? stored : stored.entries
    expect(entries).toHaveLength(1)
  })
})
