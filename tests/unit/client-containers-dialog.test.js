import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import en from '../../src/i18n/locales/en.json'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  clear: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}))

vi.mock('../../src/services/clientContainers', () => ({
  listClientContainers: mocks.list,
  clearClientContainer: mocks.clear,
  formatContainerBytes: () => '1.0 KB',
  containerWarningKey: () => 'clientContainersWarnOutbound',
}))
vi.mock('../../src/stores/notifications', () => ({
  useNotificationsStore: () => ({ success: mocks.success, error: mocks.error }),
}))

import ClientContainersDialog from '../../src/components/ClientContainersDialog.vue'

const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })

describe('client containers dialog (#394)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.confirm = vi.fn(() => true)
  })

  it('lists containers and deletes one after confirmation', async () => {
    mocks.list.mockResolvedValue([
      { name: 'outbound_client_b', entries: 3, bytes: 1024, oldest: '', newest: '' },
    ])
    mocks.clear.mockResolvedValue(3)
    const wrapper = mount(ClientContainersDialog, {
      props: { visible: true },
      global: { plugins: [i18n] },
    })
    await flushPromises()
    expect(mocks.list).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('outbound_client_b')
    expect(wrapper.text()).toContain('3')

    const deleteBtn = wrapper.findAll('button').find(button => button.text() === 'Delete')
    await deleteBtn.trigger('click')
    await flushPromises()

    expect(window.confirm).toHaveBeenCalled()
    expect(mocks.clear).toHaveBeenCalledWith('outbound_client_b')
    expect(mocks.success).toHaveBeenCalled()
    expect(mocks.list).toHaveBeenCalledTimes(2)
  })

  it('does not delete when the confirmation is rejected', async () => {
    window.confirm = vi.fn(() => false)
    mocks.list.mockResolvedValue([{ name: 'client_refill_control', entries: 1, bytes: 10 }])
    const wrapper = mount(ClientContainersDialog, {
      props: { visible: true },
      global: { plugins: [i18n] },
    })
    await flushPromises()
    const deleteBtn = wrapper.findAll('button').find(button => button.text() === 'Delete')
    await deleteBtn.trigger('click')
    await flushPromises()
    expect(mocks.clear).not.toHaveBeenCalled()
  })
})
