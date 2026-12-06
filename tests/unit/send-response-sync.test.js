import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  upload: vi.fn(async () => 1),
  setEnabled: vi.fn(),
  setAppend: vi.fn(),
}))

vi.mock('../../src/services/api', () => ({
  apiService: { sendReceive: vi.fn(async () => ({ messages: [] })) },
}))

vi.mock('../../src/services/clientSync', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    uploadToOtherClients: mocks.upload,
    isSyncEnabled: () => true,
    setSyncEnabled: mocks.setEnabled,
    setSyncAppendSupported: mocks.setAppend,
  }
})

import { handleSendReceiveResponse, sendReceiveAndProcess } from '../../src/services/message'
import { apiService } from '../../src/services/api'
import { useEchoStore } from '../../src/stores/echo'

describe('send_receive response client sync (#62)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
  })

  it('stores echo messages and forwards them to other devices', async () => {
    const response = {
      client_synchronize: true,
      client_sync_append_supported: true,
      local_packet_ids: [7],
      messages: [
        {
          message_id: 'm1', type: 'echomail', echo_name: 'General',
          sender_address: ':0:1', timestamp: 1, jws: 'jws-1',
          data: '{"subject":"Sent","body":"text"}',
        },
        { message_id: 'n1', type: 'netmail', sender_address: ':0:1', timestamp: 1 },
        { message_id: 'i1', type: 'echomail', echo_name: 'General', _internal: true, timestamp: 1 },
      ],
    }

    await handleSendReceiveResponse(response)

    const echo = useEchoStore()
    expect((echo.messages.General || []).map(m => m.message_id)).toContain('m1')
    expect(mocks.setEnabled).toHaveBeenCalledWith(true)
    expect(mocks.setAppend).toHaveBeenCalledWith(true)
    expect(mocks.upload).toHaveBeenCalledTimes(1)
    const shared = mocks.upload.mock.calls[0][0]
    expect(shared.map(m => m.message_id)).toEqual(['m1', 'n1'])
  })

  it('handles a legacy array response without sync metadata', async () => {
    const legacy = [{
      message_id: 'm2', type: 'echomail', echo_name: 'General',
      sender_address: ':0:2', timestamp: 2, jws: 'jws-2',
      data: '{"subject":"Legacy"}',
    }]
    await handleSendReceiveResponse(legacy)
    const echo = useEchoStore()
    expect((echo.messages.General || []).map(m => m.message_id)).toContain('m2')
    expect(mocks.setEnabled).not.toHaveBeenCalled()
  })

  it('sendReceiveAndProcess runs the common handler', async () => {
    apiService.sendReceive.mockResolvedValueOnce({
      client_synchronize: true,
      messages: [{
        message_id: 'm3', type: 'echomail', echo_name: 'General',
        sender_address: ':0:1', timestamp: 3, jws: 'jws-3',
        data: '{"subject":"Outbox"}',
      }],
    })
    await sendReceiveAndProcess({ messages: [] })
    expect(apiService.sendReceive).toHaveBeenCalledTimes(1)
    expect(mocks.upload).toHaveBeenCalledTimes(1)
    expect(mocks.upload.mock.calls[0][0][0].message_id).toBe('m3')
  })
})
