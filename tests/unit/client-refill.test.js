import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('../../src/services/api', () => ({
  apiService: {
    clientSynchronize: vi.fn(),
    sendReceive: vi.fn(),
  },
}))

vi.mock('../../src/services/crypto', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    // Simple reversible "encryption" so payloads can be inspected in tests.
    encryptJWE: vi.fn(async (bytes) => 'enc:' + new TextDecoder().decode(bytes)),
    decryptJWE: vi.fn(async (token) => new TextEncoder().encode(String(token).replace(/^enc:/, ''))),
  }
})

const getAll = vi.fn()
vi.mock('../../src/services/db', () => ({
  openReadConnection: vi.fn(async () => ({
    objectStoreNames: ['echo_General', '__netmail__', '__trash__', 'netmail_inbox'],
    transaction: (name) => ({
      objectStore: () => ({
        getAll: () => {
          const request = {}
          const values = name === 'echo_General'
            ? [{ message_id: 'm1', type: 'echomail', echo_name: 'General' }]
            : name === '__netmail__'
              ? [{ message_id: 'n1', type: 'netmail' }]
              : []
          getAll(values)
          queueMicrotask(() => {
            request.result = values
            request.onsuccess?.()
          })
          return request
        },
      }),
    }),
    close: vi.fn(),
  })),
}))

import { apiService } from '../../src/services/api'
import { useIdentityStore } from '../../src/stores/identity'
import { useEchoStore } from '../../src/stores/echo'
import {
  getClientId,
  setSyncEnabled,
  resetClientSync,
  flushClientAppends,
  sendClientSyncOp,
  applyOwnContainerEntries,
  takeClientContainerAcks,
  REFILL_CONTROL_CONTAINER,
} from '../../src/services/clientSync'
import {
  clientRefillState,
  pendingRefillRequests,
  startClientRefill,
  cancelClientRefill,
  getRefillReadSpec,
  noteRefillContainerEmpty,
  queueRefillRequest,
  respondToPendingRefill,
  dismissPendingRefill,
  applyRefillOps,
  handleRefillControlOps,
  loadClientRefillState,
  resetClientRefill,
} from '../../src/services/clientRefill'

function clientEntry(id, op) {
  return { id, payload: 'enc:' + JSON.stringify(op) }
}

function listWith(me, others = ['other-1']) {
  return {
    entries: [
      clientEntry(1, { op: 'add', client: me }),
      ...others.map((id, index) => clientEntry(index + 2, { op: 'add', client: id })),
    ],
  }
}

function appendPayloads() {
  return apiService.clientSynchronize.mock.calls
    .filter((call) => call[0]?.action === 'append')
    .flatMap((call) => call[0].entries || [])
    .map((entry) => ({ name: entry.name, op: JSON.parse(String(entry.payload).replace(/^enc:/, '')) }))
}

function refillRequest(requestId = 'req-1', from = 'requester-1') {
  return {
    op: 'refillRequest',
    requestId,
    from,
    container: `refill_client_${from}`,
    createdAt: Date.now(),
  }
}

describe('client refill (#387, #391)', () => {
  let me

  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('fm_policy_params', JSON.stringify({ max_message_size: '1048576' }))
    setActivePinia(createPinia())
    resetClientSync()
    resetClientRefill()
    vi.clearAllMocks()
    getAll.mockClear()
    const identity = useIdentityStore()
    identity.x25519PublicKey = new Uint8Array([1])
    identity.x25519PrivateKey = new Uint8Array([2])
    setSyncEnabled(true)
    me = getClientId()
    apiService.clientSynchronize.mockImplementation(async (request) => {
      if (request.action === 'read') return listWith(me)
      return { entries: [] }
    })
    vi.spyOn(useEchoStore(), 'addMessages').mockResolvedValue()
  })

  it('asks every other client for its mailbox and exposes a read spec', async () => {
    const state = await startClientRefill()

    expect(state.status).toBe('waiting')
    expect(state.expected).toBe(1)
    const requests = appendPayloads().filter((entry) => entry.op.op === 'refillRequest')
    expect(requests).toHaveLength(1)
    expect(requests[0].name).toBe(REFILL_CONTROL_CONTAINER)
    expect(requests[0].op.from).toBe(me)
    expect(requests[0].op.container).toBe(`refill_client_${me}`)

    expect(getRefillReadSpec()).toEqual({
      name: `refill_client_${me}`,
      limit: 10,
    })
  })

  it('does nothing when this address has no other clients', async () => {
    apiService.clientSynchronize.mockImplementation(async (request) => {
      if (request.action === 'read') return { entries: [clientEntry(1, { op: 'add', client: me })] }
      return { entries: [] }
    })
    const state = await startClientRefill()
    expect(state.status).toBe('no_clients')
    expect(getRefillReadSpec()).toBeNull()
  })

  it('streams a large refill op to the node without using the localStorage queue', async () => {
    const op = {
      op: 'refillChunk',
      requestId: 'req-large',
      from: 'me',
      index: 0,
      entries: [{ store: 'echo_General', message: { message_id: 'big', data: 'x'.repeat(2_000_000) } }],
    }
    await sendClientSyncOp('refill_client_requester-1', op)

    const parts = appendPayloads().filter(
      (entry) => entry.name === 'refill_client_requester-1',
    )
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.every((entry) => entry.op.op === 'part')).toBe(true)
    const queued = JSON.parse(localStorage.getItem('fm_client_sync_appends') || '{"entries":[]}')
    expect(queued.entries).toHaveLength(0)
  })

  it('queues an incoming request without sending the mailbox', async () => {
    const op = refillRequest()
    expect(await queueRefillRequest(op)).toBe(true)
    expect(pendingRefillRequests).toHaveLength(1)
    expect(apiService.clientSynchronize).not.toHaveBeenCalled()
    // Redelivery of the same request must not duplicate it.
    expect(await queueRefillRequest(op)).toBe(false)
    expect(pendingRefillRequests).toHaveLength(1)
  })

  it('responds manually with served, chunks and done, and only once', async () => {
    await queueRefillRequest(refillRequest())

    const sent = await respondToPendingRefill('req-1')
    expect(sent).toBe(2)
    expect(pendingRefillRequests).toHaveLength(0)

    const control = appendPayloads().filter((entry) => entry.name === REFILL_CONTROL_CONTAINER)
    expect(control[0].op.op).toBe('refillServed')
    expect(control[0].op.from).toBe(me)

    const payloads = appendPayloads().filter(
      (entry) => entry.name === 'refill_client_requester-1',
    )
    const chunk = payloads.find((entry) => entry.op.op === 'refillChunk')
    expect(chunk.op.entries.map((item) => item.store)).toEqual([
      'echo_General',
      '__netmail__',
    ])
    expect(payloads[payloads.length - 1].op.op).toBe('refillDone')
    expect(payloads[payloads.length - 1].op.messages).toBe(2)

    // The request is served and cannot be answered twice.
    apiService.clientSynchronize.mockClear()
    expect(await respondToPendingRefill('req-1')).toBe(0)
    expect(appendPayloads()).toHaveLength(0)
    expect(await queueRefillRequest(refillRequest())).toBe(false)
  })

  it('reads shared control entries without ACKing them', async () => {
    const ops = await applyOwnContainerEntries(REFILL_CONTROL_CONTAINER, [
      { id: 41, payload: 'enc:' + JSON.stringify(refillRequest('req-noback')) },
    ], { ack: false })
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe('refillRequest')
    expect(takeClientContainerAcks()).toEqual([])
  })

  it('queues shared control requests and drops them when another client serves', async () => {
    await handleRefillControlOps([refillRequest('req-shared')])
    expect(pendingRefillRequests).toHaveLength(1)

    await handleRefillControlOps([
      { op: 'refillServed', requestId: 'req-shared', from: 'other-9' },
    ])
    expect(pendingRefillRequests).toHaveLength(0)

    await handleRefillControlOps([refillRequest('req-cancel')])
    expect(pendingRefillRequests).toHaveLength(1)
    // A cancel addressed to this client as the chosen responder is ignored.
    await handleRefillControlOps([
      { op: 'refillCancel', requestId: 'req-cancel', from: 'requester-1', keep: me },
    ])
    expect(pendingRefillRequests).toHaveLength(1)
    await handleRefillControlOps([
      { op: 'refillCancel', requestId: 'req-cancel', from: 'requester-1', keep: '' },
    ])
    expect(pendingRefillRequests).toHaveLength(0)
  })

  it('dismisses a request and ignores its redelivery', async () => {
    await queueRefillRequest(refillRequest())
    expect(dismissPendingRefill('req-1')).toBe(true)
    expect(pendingRefillRequests).toHaveLength(0)
    expect(await queueRefillRequest(refillRequest())).toBe(false)
  })

  it('persists pending requests across a reload', async () => {
    await queueRefillRequest(refillRequest())
    const stored = localStorage.getItem('fm_client_refill_pending')
    resetClientRefill()
    localStorage.setItem('fm_client_refill_pending', stored)
    loadClientRefillState()
    expect(pendingRefillRequests.map((entry) => entry.requestId)).toEqual(['req-1'])
  })

  it('accepts only the first responder and cancels the others', async () => {
    apiService.clientSynchronize.mockImplementation(async (request) => {
      if (request.action === 'read') return listWith(me, ['other-1', 'other-2'])
      return { entries: [] }
    })
    await startClientRefill()
    expect(clientRefillState.expected).toBe(2)

    await handleRefillControlOps([
      { op: 'refillServed', requestId: clientRefillState.requestId, from: 'other-2' },
    ])
    await applyRefillOps([
      {
        op: 'refillChunk',
        requestId: clientRefillState.requestId,
        from: 'other-1',
        entries: [{ store: 'echo_General', message: { message_id: 'ignored', data: '{}' } }],
      },
      {
        op: 'refillChunk',
        requestId: clientRefillState.requestId,
        from: 'other-2',
        entries: [{ store: 'echo_General', message: { message_id: 'from-2', data: '{}' } }],
      },
      { op: 'refillDone', requestId: clientRefillState.requestId, from: 'other-2', messages: 1 },
    ])

    expect(clientRefillState.status).toBe('done')
    expect(clientRefillState.servedBy).toBe('other-2')
    const cancels = appendPayloads().filter((entry) => entry.op.op === 'refillCancel')
    expect(cancels).toHaveLength(1)
    expect(cancels[0].name).toBe(REFILL_CONTROL_CONTAINER)
    expect(cancels[0].op.keep).toBe('other-2')
    expect(useEchoStore().addMessages).not.toHaveBeenCalledWith(
      'General',
      [expect.objectContaining({ message_id: 'ignored' })],
    )
    expect(useEchoStore().addMessages).toHaveBeenCalledWith(
      'General',
      [expect.objectContaining({ message_id: 'from-2' })],
    )
  })

  it('cancels the request on every client and drains the container', async () => {
    apiService.clientSynchronize.mockImplementation(async (request) => {
      if (request.action === 'read') return listWith(me, ['other-1', 'other-2'])
      return { entries: [] }
    })
    await startClientRefill()
    const container = clientRefillState.container
    await cancelClientRefill()

    expect(clientRefillState.status).toBe('idle')
    const cancels = appendPayloads().filter((entry) => entry.op.op === 'refillCancel')
    expect(cancels).toHaveLength(1)
    expect(cancels[0].name).toBe(REFILL_CONTROL_CONTAINER)
    expect(cancels[0].op.keep).toBe('')
    // In-flight chunks are still ACKed; stop when the container is empty.
    expect(getRefillReadSpec()).toEqual({ name: container, limit: 10 })
    noteRefillContainerEmpty(container)
    expect(getRefillReadSpec()).toBeNull()
  })

  it('imports chunks, tracks progress and finishes after done', async () => {
    await startClientRefill()
    const requestId = clientRefillState.requestId
    const echo = useEchoStore()

    await handleRefillControlOps([
      { op: 'refillServed', requestId, from: 'other-1' },
    ])
    await applyRefillOps([
      {
        op: 'refillChunk',
        requestId,
        from: 'other-1',
        entries: [
          { store: 'echo_General', message: { message_id: 'm1', data: '{}' } },
          { store: '__netmail__', message: { message_id: 'n1', data: '{}' } },
        ],
      },
      { op: 'refillDone', requestId, from: 'other-1', messages: 2 },
    ])

    expect(echo.addMessages).toHaveBeenCalledWith(
      'General',
      [expect.objectContaining({ message_id: 'm1' })],
    )
    expect(echo.addMessages).toHaveBeenCalledWith(
      '__netmail__',
      [expect.objectContaining({ message_id: 'n1' })],
    )
    expect(clientRefillState.messages).toBe(2)
    expect(clientRefillState.status).toBe('done')
    expect(clientRefillState.active).toBe(false)
    expect(getRefillReadSpec()).toEqual({
      name: `refill_client_${me}`,
      limit: 10,
    })
  })
})
