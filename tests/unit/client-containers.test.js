import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/services/api', () => ({
  apiService: {
    clientSynchronize: vi.fn(),
  },
}))

import { apiService } from '../../src/services/api'
import {
  listClientContainers,
  clearClientContainer,
  formatContainerBytes,
  containerWarningKey,
} from '../../src/services/clientContainers'

describe('client containers (#394)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('lists and normalizes the containers of the address', async () => {
    apiService.clientSynchronize.mockResolvedValue({
      containers: [
        { name: 'outbound_client_b', entries: '2', bytes: '2048' },
        { name: 'client_synchronize', entries: 3, bytes: 100, oldest: '2026-11-22T10:00:00Z' },
        { bad: true },
      ],
    })
    const list = await listClientContainers()
    expect(apiService.clientSynchronize).toHaveBeenCalledWith({ action: 'containers' })
    expect(list.map(item => item.name)).toEqual(['client_synchronize', 'outbound_client_b'])
    expect(list[1].entries).toBe(2)
    expect(list[0].oldest).toBe('2026-11-22T10:00:00Z')
  })

  it('clears one container by name', async () => {
    apiService.clientSynchronize.mockResolvedValue({ name: 'outbound_client_b', deleted: 4 })
    expect(await clearClientContainer('outbound_client_b')).toBe(4)
    expect(apiService.clientSynchronize).toHaveBeenCalledWith({
      action: 'clear',
      name: 'outbound_client_b',
    })
  })

  it('formats sizes and warns according to the container kind', () => {
    expect(formatContainerBytes(512)).toBe('512 B')
    expect(formatContainerBytes(2048)).toBe('2.0 KB')
    expect(formatContainerBytes(2 * 1024 * 1024)).toBe('2.0 MB')
    expect(containerWarningKey('client_synchronize')).toBe('clientContainersWarnList')
    expect(containerWarningKey('client_refill_control')).toBe('clientContainersWarnControl')
    expect(containerWarningKey('refill_client_a')).toBe('clientContainersWarnRefill')
    expect(containerWarningKey('outbound_client_a')).toBe('clientContainersWarnOutbound')
  })
})
