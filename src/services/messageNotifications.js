// Local per-echo notification engine. Rules and the "already notified" ledger
// live in the browser; no notification decisions are sent to the node.
import { base64UrlDecode } from './crypto.js'
import * as db from './db.js'
import { resolveAddress } from './addressMap.js'

const NOTIFIED_KEY = 'fm_notified_messages'
const MAX_NOTIFIED = 2000
const PROTOCOL_TYPES = new Set([
  'vote', 'election', 'merge', 'conflict', 'recover', 'refill',
  'change_policy', 'remove_echo', 'excommunicate', 'appeal', 'broadcast',
])

function parseData(msg) {
  if (!msg) return {}
  if (msg.data && typeof msg.data === 'object') return msg.data
  try { return JSON.parse(typeof msg.data === 'string' && msg.data ? msg.data : '{}') } catch { return {} }
}

function jwsKid(token) {
  if (!token || typeof token !== 'string') return ''
  const part = token.split('.')[0]
  if (!part) return ''
  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(part)))
    return typeof header.kid === 'string' ? header.kid : ''
  } catch { return '' }
}

function normalizeAddress(value) {
  const raw = String(value || '').trim()
  if (!raw || raw.toLowerCase() === 'all') return ''
  const m = raw.match(/^@?:?([0-9]+(?::[0-9]+)+)$/)
  if (m) return ':' + m[1]
  return raw
}

function addressesIn(value) {
  if (!value) return []
  const text = Array.isArray(value) ? value.join(',') : String(value)
  const out = []
  for (const part of text.split(',')) {
    const address = normalizeAddress(part)
    if (address) out.push(resolveAddress(address))
  }
  return out
}

function mentionsIn(value) {
  if (!value) return []
  const text = Array.isArray(value) ? value.join('\n') : String(value)
  const out = []
  const re = /@:?([0-9]+(?::[0-9]+)+)/g
  let match
  while ((match = re.exec(text))) out.push(resolveAddress(':' + match[1]))
  return out
}

function normalizeSubject(subject) {
  return String(subject || '')
    .replace(/^(Re:\s*|re:\s*|RE:\s*|Re\s+|re\s+|RE\s+|Re|re|RE)/, '')
    .replace(/^(Fwd:\s*|fwd:\s*|FWD:\s*|Fw:\s*|fw:\s*)/i, '')
    .trim()
}

function isOwnMessage(msg, identity) {
  if (!msg || !identity) return true
  if (msg.sender_address && identity.user?.address === msg.sender_address) return true
  const kid = jwsKid(msg.jws)
  return !!(kid && identity.keyThumbprint && kid === identity.keyThumbprint)
}

function isToMe(msg, data, identity) {
  const me = identity?.user?.address
  if (!me) return false
  if (msg.type === 'netmail' && msg.recipient_address === me) return true
  if (addressesIn(data.to).includes(me)) return true
  return mentionsIn([data.body, data.message, data.subject]).includes(me)
}

function readNotified() {
  try {
    const raw = JSON.parse(localStorage.getItem(NOTIFIED_KEY) || '[]')
    return new Set(Array.isArray(raw) ? raw : [])
  } catch { return new Set() }
}

function saveNotified(set) {
  const list = [...set].slice(-MAX_NOTIFIED)
  try { localStorage.setItem(NOTIFIED_KEY, JSON.stringify(list)) } catch { /* ignore */ }
}

export function messageKey(echoName, msg) {
  return `${echoName}\u0000${msg?.message_id || ''}`
}

export function wasNotified(echoName, msg) {
  return readNotified().has(messageKey(echoName, msg))
}

export function markNotified(echoName, msg) {
  if (!msg?.message_id) return
  const set = readNotified()
  set.add(messageKey(echoName, msg))
  saveNotified(set)
}

/** Rule of an echo merged with the defaults. */
export function echoRule(settings, echoName) {
  const notifications = settings?.notifications || {}
  const defaults = notifications.defaultRule || { any: false, toMe: true, myThreads: true, fromUsers: [] }
  if (echoName === '__netmail__') {
    const rule = notifications.echoRules?.['__netmail__']
    return { ...defaults, toMe: true, ...(rule || {}) }
  }
  return {
    ...defaults,
    ...(notifications.echoRules?.[echoName] || {}),
    fromUsers: [
      ...(defaults.fromUsers || []),
      ...((notifications.echoRules?.[echoName]?.fromUsers) || []),
    ],
  }
}

export function ruleEnabled(settings, echoName) {
  const notifications = settings?.notifications || {}
  if (notifications.enabled === false) return false
  const rule = echoRule(settings, echoName)
  return rule.enabled !== false && (rule.any || rule.toMe || rule.myThreads || (rule.fromUsers || []).length > 0)
}

function senderMatches(rule, msg, data) {
  const kid = jwsKid(msg.jws)
  const list = rule.fromUsers || []
  for (const entry of list) {
    if (entry.thumbprint && kid && entry.thumbprint === kid) return { match: true, entry, kid }
    if (entry.address && resolveAddress(msg.sender_address) === resolveAddress(entry.address)) return { match: true, entry, kid }
  }
  return { match: false }
}

async function messagesForEcho(echoName) {
  try {
    const { useEchoStore } = await import('../stores/echo.js')
    const store = useEchoStore()
    if (Array.isArray(store.messages?.[echoName]) && store.messages[echoName].length > 0) {
      return store.messages[echoName]
    }
  } catch { /* ignore */ }
  try { return await db.getAllMessages(echoName) } catch { return [] }
}

async function inMyThread(msg, data, echoName, identity) {
  const subject = normalizeSubject(data.subject)
  const list = await messagesForEcho(echoName)
  if (!Array.isArray(list) || list.length === 0) return false
  const byId = new Map(list.filter(m => m?.message_id).map(m => [m.message_id, m]))
  const mine = (m) => isOwnMessage(m, identity)
  let cur = msg
  const seen = new Set()
  while (cur && !seen.has(cur.message_id)) {
    seen.add(cur.message_id)
    const parentId = cur.reply_to_message_id || cur._reply_to
    if (!parentId) break
    const parent = byId.get(parentId)
    if (!parent) break
    if (mine(parent)) return true
    cur = parent
  }
  if (!subject) return false
  return list.some(m => mine(m) && normalizeSubject(parseData(m).subject) === subject)
}

/**
 * Decide whether a message should notify. Returns false or a small descriptor.
 * Matching sender rules are updated (thumbprint -> current address) in place.
 */
export async function matchMessage(msg, echoName, identity, settings) {
  if (!msg || !msg.message_id || msg._internal) return false
  if (isOwnMessage(msg, identity)) return false
  if (PROTOCOL_TYPES.has(msg.type)) return false
  if (!['echomail', 'announcement', 'netmail'].includes(msg.type)) return false
  if (settings?.notifications?.enabled === false) return false
  const rule = echoRule(settings, echoName)
  if (rule.enabled === false) return false
  if (!rule.any && !rule.toMe && !rule.myThreads && !(rule.fromUsers || []).length) return false

  const data = parseData(msg)
  if (rule.any) return { reason: 'any', rule }
  if (rule.toMe && isToMe(msg, data, identity)) return { reason: 'toMe', rule }

  const sender = senderMatches(rule, msg, data)
  if (sender.match) {
    if (sender.kid && sender.entry && sender.entry.address !== msg.sender_address) {
      sender.entry.address = msg.sender_address
      if (sender.entry.thumbprint) sender.entry.thumbprint = sender.kid
    }
    return { reason: 'from', rule }
  }
  if (rule.myThreads && await inMyThread(msg, data, echoName, identity)) {
    return { reason: 'thread', rule }
  }
  return false
}

function notificationBody(msg, data) {
  const sender = data.sender_name || msg.sender_address || ''
  const subject = data.subject || ''
  const body = String(data.body || data.message || '').replace(/\s+/g, ' ').trim()
  return {
    title: subject || sender || 'FM',
    message: [sender, body.slice(0, 180)].filter(Boolean).join(': '),
  }
}

function showNotification(echoName, msg, data, rule, settings) {
  const text = notificationBody(msg, data)
  const isNetmail = msg.type === 'netmail' || echoName === '__netmail__'
  const title = isNetmail ? `✉ ${text.title}` : `${echoName}: ${text.title}`
  // The in-app toast is always useful while the page is open.
  import('../stores/notifications.js').then(({ useNotificationsStore }) => {
    useNotificationsStore().addNotification({
      type: 'info',
      title,
      message: text.message,
      duration: 8000,
    })
  }).catch(() => {})
  // Browser notification only when enabled and either the tab is hidden or
  // the user explicitly asked for desktop alerts.
  try {
    const wantDesktop = settings?.notifications?.desktopAlerts === true
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted'
        && (document.visibilityState === 'hidden' || wantDesktop)) {
      const n = new Notification(title, {
        body: text.message,
        tag: `${echoName}:${msg.message_id}`,
        data: { echoName, messageId: msg.message_id },
      })
      n.onclick = () => {
        window.focus()
        window.dispatchEvent(new CustomEvent('fm-open-message', { detail: { echoName, messageId: msg.message_id } }))
        n.close()
      }
    }
  } catch { /* notifications are best effort */ }
}

/** Notify about freshly received messages. Safe to call with duplicates. */
export async function notifyIncomingMessages(messages, options = {}) {
  const { identity, settings } = options
  if (!Array.isArray(messages) || messages.length === 0) return 0
  let sent = 0
  for (const msg of messages) {
    if (!msg || msg._internal) continue
    const echoName = msg.type === 'netmail' ? '__netmail__' : (msg.echo_name || msg.echo)
    if (!echoName) continue
    if (wasNotified(echoName, msg)) continue
    const match = await matchMessage(msg, echoName, identity, settings)
    if (!match) continue
    markNotified(echoName, msg)
    showNotification(echoName, msg, parseData(msg), match.rule, settings)
    sent++
  }
  return sent
}

export async function requestDesktopPermission() {
  if (typeof Notification === 'undefined') return 'unsupported'
  if (Notification.permission === 'granted') return 'granted'
  return Notification.requestPermission()
}
