import { describe, it, expect, beforeEach } from 'vitest'
import { matchMessage, echoRule } from '../../src/services/messageNotifications'

const identity = {
  user: { address: ':0:1:1' },
  keyThumbprint: 'my-thumb',
}

function settingsWith(rule) {
  return {
    notifications: {
      enabled: true,
      defaultRule: { any: false, toMe: true, myThreads: true, fromUsers: [] },
      echoRules: { General: { enabled: true, ...rule } },
    },
  }
}

function message(data, sender = ':0:2:1') {
  return {
    message_id: 'm1',
    type: 'echomail',
    echo_name: 'General',
    sender_address: sender,
    data: JSON.stringify(data),
    timestamp: 1,
  }
}

describe('local message notification rules', () => {
  beforeEach(() => localStorage.clear())

  it('notifies when any message is selected', async () => {
    const match = await matchMessage(
      message({ subject: 'hi' }),
      'General',
      identity,
      settingsWith({ any: true, toMe: false, myThreads: false }),
    )
    expect(match?.reason).toBe('any')
  })

  it('matches the To field and @mentions', async () => {
    const byTo = await matchMessage(
      message({ subject: 'hi', to: ':0:1:1' }),
      'General',
      identity,
      settingsWith({ any: false, toMe: true, myThreads: false }),
    )
    expect(byTo?.reason).toBe('toMe')

    const byTag = await matchMessage(
      message({ subject: 'hi', body: 'hello @:0:1:1' }),
      'General',
      identity,
      settingsWith({ any: false, toMe: true, myThreads: false }),
    )
    expect(byTag?.reason).toBe('toMe')
  })

  it('matches a selected sender address', async () => {
    const match = await matchMessage(
      message({ subject: 'hi' }),
      'General',
      identity,
      settingsWith({
        any: false,
        toMe: false,
        myThreads: false,
        fromUsers: [{ address: ':0:2:1' }],
      }),
    )
    expect(match?.reason).toBe('from')
  })

  it('never notifies for own messages', async () => {
    const match = await matchMessage(
      message({ subject: 'hi' }, ':0:1:1'),
      'General',
      identity,
      settingsWith({ any: true }),
    )
    expect(match).toBe(false)
  })

  it('returns defaults for an echo without an explicit rule', () => {
    const settings = {
      notifications: {
        defaultRule: { any: false, toMe: true, myThreads: false, fromUsers: [] },
        echoRules: {},
      },
    }
    expect(echoRule(settings, 'Other').toMe).toBe(true)
    expect(echoRule(settings, '__netmail__').toMe).toBe(true)
  })
})
