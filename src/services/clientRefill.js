// Refill between the clients (devices) of one address (#387, #391).
//
// The requester broadcasts a refillRequest through the normal
// outbound_client_<id> queues. A responder does NOT send its mailbox
// automatically: it stores the request and waits for the user to press
// "Respond" in the client-synchronization block. The first responder to start
// serving becomes the single responder for this request; the requester cancels
// the others. The requester can cancel at any time and responders drop the
// pending request.
//
// Chunks go to the requester's refill_client_<requesterID> container; the
// requester imports them with the usual echo-store de-duplication and ACKs the
// consumed entries. Cancelled/finished containers are drained for a while so
// in-flight chunks do not leave tails on the node.
import { reactive } from 'vue'
import {
  REFILL_CONTROL_CONTAINER,
  getClientId,
  isSyncEnabled,
  ensureRegistered,
  listClients,
  readContainerOps,
  sendClientSyncOp,
} from './clientSync'
import { apiService } from './api'

export const REFILL_CONTAINER_PREFIX = 'refill_client_'
const ACTIVE_KEY = 'fm_client_refill_active'
const SERVED_KEY = 'fm_client_refill_served'
const PENDING_KEY = 'fm_client_refill_pending'
const DRAIN_KEY = 'fm_client_refill_drain'
// A large mailbox is transferred in parts and may take several poll cycles.
const TIMEOUT_MS = 10 * 60 * 1000
// A request older than the requester's timeout is useless: the requester has
// already given up. Do not prompt the user for it.
const PENDING_TTL_MS = TIMEOUT_MS
// Keep reading the requester container after a cancel/finish so chunks that
// were already in flight are ACKed and removed from the node.
const DRAIN_MS = TIMEOUT_MS
const CHUNK_MESSAGES = 50
const CHUNK_BYTES = 256 * 1024
// Give other devices time to read the shared request/served/cancel entries
// before the requester deletes them from the control container.
const CONTROL_CLEANUP_DELAY_MS = 60 * 1000
// Small enough to keep one send_receive response manageable while a bulk
// container is drained over several polls.
export const REFILL_READ_LIMIT = 10

export const clientRefillState = reactive({
  status: 'idle', // idle | waiting | receiving | done | partial | no_clients | error
  active: false,
  requestId: '',
  container: '',
  expected: 0,
  done: 0,
  servedBy: '',
  messages: 0,
  startedAt: 0,
  error: '',
  // Request id currently being served by this device (empty when idle).
  responding: '',
})

/** Full refill requests waiting for the user's Respond button. */
export const pendingRefillRequests = reactive([])

let activeRefill = null
let drainingRefill = null
let pendingLoaded = false
let respondingRequestId = ''
const controlCleanupTimers = new Set()

function uniqueId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  } catch { /* ignore */ }
  return `refill-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/** Short client id for the UI (full ids are UUIDs). */
export function shortClientId(id) {
  const text = String(id || '')
  return text.length > 8 ? `${text.slice(0, 8)}…` : text
}

function loadServed() {
  try {
    const raw = JSON.parse(localStorage.getItem(SERVED_KEY) || '[]')
    return Array.isArray(raw) ? raw.filter(id => typeof id === 'string') : []
  } catch {
    return []
  }
}

function markServed(requestId) {
  if (!requestId) return
  const served = loadServed()
  if (!served.includes(requestId)) served.push(requestId)
  try {
    localStorage.setItem(SERVED_KEY, JSON.stringify(served.slice(-50)))
  } catch { /* ignore */ }
}

function persistActiveRefill() {
  if (!activeRefill) {
    try { localStorage.removeItem(ACTIVE_KEY) } catch { /* ignore */ }
    return
  }
  try {
    localStorage.setItem(ACTIVE_KEY, JSON.stringify(activeRefill))
  } catch { /* ignore */ }
}

function persistPending() {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(pendingRefillRequests))
  } catch { /* ignore */ }
}

function persistDrain() {
  try {
    if (drainingRefill) {
      localStorage.setItem(DRAIN_KEY, JSON.stringify(drainingRefill))
    } else {
      localStorage.removeItem(DRAIN_KEY)
    }
  } catch { /* ignore */ }
}

function ensurePendingLoaded() {
  if (pendingLoaded) return pendingRefillRequests
  pendingLoaded = true
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]')
    const now = Date.now()
    for (const item of Array.isArray(raw) ? raw : []) {
      if (!item?.requestId || !item?.from || !item?.container) continue
      const createdAt = Number(item.createdAt) || Number(item.receivedAt) || 0
      if (createdAt > 0 && now - createdAt > PENDING_TTL_MS) continue
      if (loadServed().includes(item.requestId)) continue
      if (pendingRefillRequests.some(entry => entry.requestId === item.requestId)) continue
      pendingRefillRequests.push({
        requestId: String(item.requestId),
        from: String(item.from),
        container: String(item.container),
        createdAt,
        receivedAt: Number(item.receivedAt) || now,
      })
    }
  } catch { /* ignore */ }
  persistPending()
  return pendingRefillRequests
}

function loadDrain() {
  try {
    const raw = JSON.parse(localStorage.getItem(DRAIN_KEY) || 'null')
    if (!raw?.container || Number(raw.until) <= Date.now()) {
      drainingRefill = null
      persistDrain()
      return
    }
    drainingRefill = { container: String(raw.container), until: Number(raw.until) }
  } catch {
    drainingRefill = null
  }
}

function startDrain(container) {
  if (!container) return
  drainingRefill = { container, until: Date.now() + DRAIN_MS }
  persistDrain()
}

function syncState() {
  if (!activeRefill) {
    clientRefillState.active = false
    clientRefillState.requestId = ''
    clientRefillState.container = ''
    clientRefillState.expected = 0
    clientRefillState.done = 0
    clientRefillState.servedBy = ''
    clientRefillState.messages = 0
    clientRefillState.startedAt = 0
    clientRefillState.responding = respondingRequestId
    return
  }
  clientRefillState.active = true
  clientRefillState.requestId = activeRefill.requestId
  clientRefillState.container = activeRefill.container
  clientRefillState.expected = activeRefill.expected.length
  clientRefillState.done = activeRefill.done.length
  clientRefillState.servedBy = activeRefill.servedBy || ''
  clientRefillState.messages = activeRefill.messages
  clientRefillState.startedAt = activeRefill.startedAt
  clientRefillState.responding = respondingRequestId
}

function finishClientRefill(status) {
  const current = activeRefill
  if (current) {
    clientRefillState.messages = current.messages
    clientRefillState.expected = current.expected.length
    clientRefillState.done = current.done.length
    clientRefillState.servedBy = current.servedBy || ''
    // Let the next polls ACK chunks that another responder is still sending.
    startDrain(current.container)
  }
  clientRefillState.status = status
  clientRefillState.active = false
  clientRefillState.error = ''
  if (current) scheduleControlCleanup(current.requestId)
  activeRefill = null
  persistActiveRefill()
}

/**
 * Remove this request's entries from the shared control container after a
 * grace period. They are never ACKed (all devices read the same entries), so
 * without this they would stay until the node cleanup.
 */
function scheduleControlCleanup(requestId) {
  if (!requestId) return
  try {
    const timer = setTimeout(() => {
      controlCleanupTimers.delete(timer)
      void cleanupControlEntries(requestId)
    }, CONTROL_CLEANUP_DELAY_MS)
    controlCleanupTimers.add(timer)
  } catch { /* ignore */ }
}

async function cleanupControlEntries(requestId) {
  try {
    const entries = await readContainerOps(REFILL_CONTROL_CONTAINER)
    const ids = entries
      .filter(entry => String(entry.op?.requestId || '') === requestId)
      .map(entry => Number(entry.id))
      .filter(id => Number.isFinite(id))
    if (ids.length === 0) return
    await apiService.clientSynchronize({
      action: 'delete',
      name: REFILL_CONTROL_CONTAINER,
      ids,
    })
  } catch (err) {
    console.warn('[clientRefill] control cleanup failed:', err.message)
  }
}

/** Rehydrate the active request and pending requests after a page reload. */
export function loadClientRefillState() {
  ensurePendingLoaded()
  loadDrain()
  if (activeRefill) return clientRefillState
  try {
    const raw = JSON.parse(localStorage.getItem(ACTIVE_KEY) || 'null')
    if (!raw || !raw.requestId || !raw.container || !Array.isArray(raw.expected)) {
      syncState()
      return clientRefillState
    }
    activeRefill = {
      requestId: raw.requestId,
      container: raw.container,
      expected: raw.expected.filter(id => typeof id === 'string'),
      done: Array.isArray(raw.done) ? raw.done.filter(id => typeof id === 'string') : [],
      servedBy: typeof raw.servedBy === 'string' ? raw.servedBy : '',
      messages: Number(raw.messages) || 0,
      startedAt: Number(raw.startedAt) || Date.now(),
    }
    syncState()
    if (activeRefill.servedBy && activeRefill.done.includes(activeRefill.servedBy)) {
      finishClientRefill('done')
    } else if (activeRefill.servedBy) {
      clientRefillState.status = 'receiving'
    } else {
      clientRefillState.status = activeRefill.done.length > 0 ? 'receiving' : 'waiting'
    }
    if (Date.now() - activeRefill.startedAt > TIMEOUT_MS) {
      const current = activeRefill
      void sendRefillCancel(current)
      finishClientRefill('partial')
    }
  } catch {
    syncState()
  }
  return clientRefillState
}

/** Read spec for send_receive while a refill is active or being drained. */
export function getRefillReadSpec() {
  if (activeRefill) {
    if (Date.now() - activeRefill.startedAt > TIMEOUT_MS) {
      const current = activeRefill
      void sendRefillCancel(current)
      finishClientRefill('partial')
      return getDrainReadSpec()
    }
    return { name: activeRefill.container, limit: REFILL_READ_LIMIT }
  }
  return getDrainReadSpec()
}

function getDrainReadSpec() {
  if (!drainingRefill) return null
  if (Date.now() > drainingRefill.until) {
    drainingRefill = null
    persistDrain()
    return null
  }
  return { name: drainingRefill.container, limit: REFILL_READ_LIMIT }
}

/** Stop draining when the container came back empty (all chunks ACKed). */
export function noteRefillContainerEmpty(name) {
  if (drainingRefill?.container !== name) return
  drainingRefill = null
  persistDrain()
}

/** Ask all other clients of this address for their full mailbox. */
export async function startClientRefill() {
  if (!isSyncEnabled()) {
    clientRefillState.status = 'error'
    clientRefillState.error = 'disabled'
    return clientRefillState
  }
  if (activeRefill) return clientRefillState
  await ensureRegistered()
  let clients = []
  try {
    clients = await listClients()
  } catch (err) {
    console.warn('[clientRefill] client list failed:', err.message)
  }
  const me = getClientId()
  const others = clients.filter(id => id && id !== me)
  if (others.length === 0) {
    clientRefillState.status = 'no_clients'
    clientRefillState.error = ''
    return clientRefillState
  }
  const requestId = uniqueId()
  const container = REFILL_CONTAINER_PREFIX + me
  activeRefill = {
    requestId,
    container,
    expected: [...others],
    done: [],
    servedBy: '',
    messages: 0,
    startedAt: Date.now(),
  }
  clientRefillState.status = 'waiting'
  clientRefillState.error = ''
  syncState()
  persistActiveRefill()

  const op = {
    op: 'refillRequest',
    requestId,
    from: me,
    container,
    createdAt: Date.now(),
  }
  let sent = false
  try {
    // One shared entry for every client of the address. The control container
    // is read without ACK: a per-client ACK would delete it for everyone.
    sent = await sendClientSyncOp(REFILL_CONTROL_CONTAINER, op)
  } catch (err) {
    console.warn('[clientRefill] request send failed:', err.message)
  }
  if (!sent) {
    finishClientRefill('error')
    clientRefillState.error = 'queue'
    return clientRefillState
  }
  return clientRefillState
}

/**
 * Store an incoming refill request and wait for the user's Respond button.
 * Nothing is sent here: the full mailbox is only shared on demand.
 */
export async function queueRefillRequest(op) {
  if (!op || op.op !== 'refillRequest' || !isSyncEnabled()) return false
  ensurePendingLoaded()
  const requestId = String(op.requestId || '')
  const from = String(op.from || '')
  const me = getClientId()
  if (!requestId || !from || from === me) return false
  const container = REFILL_CONTAINER_PREFIX + from
  if (op.container && op.container !== container) return false
  if (loadServed().includes(requestId)) return false
  if (pendingRefillRequests.some(entry => entry.requestId === requestId)) return false
  const createdAt = Number(op.createdAt) || Date.now()
  if (Date.now() - createdAt > PENDING_TTL_MS) return false

  pendingRefillRequests.push({
    requestId,
    from,
    container,
    createdAt,
    receivedAt: Date.now(),
  })
  clientRefillState.error = ''
  persistPending()
  notifyRefillRequest(from)
  return true
}

/** Remove a pending request (requester cancelled it). */
export function dismissPendingRefill(requestId) {
  ensurePendingLoaded()
  const index = pendingRefillRequests.findIndex(entry => entry.requestId === requestId)
  if (index < 0) return false
  pendingRefillRequests.splice(index, 1)
  markServed(requestId)
  persistPending()
  return true
}

/** Send this device's full mailbox for a pending request (manual action). */
export async function respondToPendingRefill(requestId) {
  ensurePendingLoaded()
  if (!isSyncEnabled() || respondingRequestId) return 0
  const pending = pendingRefillRequests.find(entry => entry.requestId === requestId)
  if (!pending) return 0

  respondingRequestId = requestId
  clientRefillState.responding = requestId
  clientRefillState.error = ''
  try {
    const me = getClientId()
    // Tell the requester who is serving this request. Chunks alone also
    // select a responder, but this lets the requester cancel the others
    // before the first (potentially large) chunk is built.
    if (!(await sendClientSyncOp(REFILL_CONTROL_CONTAINER, {
      op: 'refillServed',
      requestId: pending.requestId,
      from: me,
    }))) {
      throw new Error('client sync is disabled')
    }

    const items = await collectAllMail()
    const chunks = buildRefillChunks(items)
    for (let index = 0; index < chunks.length; index++) {
      if (!(await sendClientSyncOp(pending.container, {
        op: 'refillChunk',
        requestId: pending.requestId,
        from: me,
        index,
        entries: chunks[index],
      }))) {
        throw new Error('client sync is disabled')
      }
    }
    if (!(await sendClientSyncOp(pending.container, {
      op: 'refillDone',
      requestId: pending.requestId,
      from: me,
      messages: items.length,
      chunks: chunks.length,
    }))) {
      throw new Error('client sync is disabled')
    }

    markServed(pending.requestId)
    dismissPendingRefill(pending.requestId)
    notifyRefillSent(pending.from, items.length)
    return items.length
  } catch (err) {
    clientRefillState.error = 'respond'
    console.warn('[clientRefill] sending full mailbox failed:', err.message)
    notifyRefillError(pending.from, err.message)
    return 0
  } finally {
    respondingRequestId = ''
    clientRefillState.responding = ''
  }
}

/** Stop waiting and tell the other clients to drop the request. */
export async function cancelClientRefill() {
  const current = activeRefill
  if (current) {
    await sendRefillCancel(current)
    finishClientRefill('idle')
  } else {
    clientRefillState.status = 'idle'
    clientRefillState.error = ''
  }
  return clientRefillState
}

/**
 * One shared cancel entry for the whole address. `keep` is the chosen
 * responder (empty on a manual cancel): every other client drops the pending
 * request, the chosen one ignores it.
 */
async function sendRefillCancel(refill, keep = '') {
  if (!refill) return false
  try {
    return await sendClientSyncOp(REFILL_CONTROL_CONTAINER, {
      op: 'refillCancel',
      requestId: refill.requestId,
      from: getClientId(),
      keep,
    })
  } catch (err) {
    console.warn('[clientRefill] cancel send failed:', err.message)
    return false
  }
}

/** Accept the first responder and cancel the other devices. */
async function chooseResponder(from, refill) {
  if (!refill || !from || refill.servedBy) return
  refill.servedBy = from
  syncState()
  persistActiveRefill()
  await sendRefillCancel(refill, from)
}

/**
 * Apply refill control ops from the shared container. They are read without
 * ACK: every client sees the same request, served claim and cancel entry.
 */
export async function handleRefillControlOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return
  const me = getClientId()
  for (const op of ops) {
    if (!op || !op.op) continue
    const requestId = String(op.requestId || '')
    if (!requestId) continue
    const from = String(op.from || '')
    if (op.op === 'refillRequest') {
      await queueRefillRequest(op)
      continue
    }
    if (op.op === 'refillServed') {
      if (!from || from === me) continue
      if (activeRefill && activeRefill.requestId === requestId) {
        await chooseResponder(from, activeRefill)
      }
      // Another device is already serving a request we also see.
      if (pendingRefillRequests.some(entry => entry.requestId === requestId)) {
        dismissPendingRefill(requestId)
      }
      continue
    }
    if (op.op === 'refillCancel') {
      const keep = String(op.keep || '')
      // Ignore our own cancel and the cancel addressed to us as the chosen
      // responder: our pending request is already being served.
      if (from === me || keep === me) continue
      dismissPendingRefill(requestId)
    }
  }
}

/** Collect this client's complete local mail from IndexedDB. */
async function collectAllMail() {
  const db = await import('./db')
  const conn = await db.openReadConnection()
  const items = []
  try {
    const stores = Array.from(conn.objectStoreNames)
      .filter(name => name === '__netmail__' || name.startsWith('echo_'))
    for (const storeName of stores) {
      const messages = await new Promise((resolve, reject) => {
        const tx = conn.transaction(storeName, 'readonly')
        const request = tx.objectStore(storeName).getAll()
        request.onsuccess = () => resolve(request.result || [])
        request.onerror = () => reject(request.error)
      })
      for (const message of messages) {
        if (message && message.message_id) items.push({ store: storeName, message })
      }
    }
  } finally {
    try { conn.close() } catch { /* ignore */ }
  }
  return items
}

function buildRefillChunks(items) {
  const chunks = []
  let current = []
  let bytes = 0
  for (const item of items) {
    const size = JSON.stringify(item).length
    if (current.length > 0 &&
        (current.length >= CHUNK_MESSAGES || bytes + size > CHUNK_BYTES)) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(item)
    bytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/** Import refill chunk entries into the echo store (dedup by message_id). */
async function importRefillEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 0
  const { useEchoStore } = await import('../stores/echo')
  const echo = useEchoStore()
  const byStore = new Map()
  for (const item of entries) {
    if (!item || typeof item.store !== 'string' || !item.message) continue
    if (item.store !== '__netmail__' && !item.store.startsWith('echo_')) continue
    if (!byStore.has(item.store)) byStore.set(item.store, [])
    byStore.get(item.store).push(item.message)
  }
  let imported = 0
  for (const [store, messages] of byStore) {
    const echoName = store === '__netmail__' ? '__netmail__' : store.slice('echo_'.length)
    try {
      await echo.addMessages(echoName, messages)
      imported += messages.length
    } catch (err) {
      console.warn('[clientRefill] import failed:', echoName, err.message)
    }
  }
  return imported
}

/**
 * Apply ops read from the requester's refill container. The first responder
 * (refillServed or first chunk) wins; other chunks are ACKed but ignored.
 */
export async function applyRefillOps(ops) {
  if (!activeRefill || !Array.isArray(ops) || ops.length === 0) return 0
  let imported = 0
  for (const op of ops) {
    if (!op || op.requestId !== activeRefill.requestId) continue
    const from = String(op.from || '')
    if (op.op === 'refillServed') {
      await chooseResponder(from, activeRefill)
      continue
    }
    if (op.op === 'refillChunk') {
      if (!activeRefill.servedBy) await chooseResponder(from, activeRefill)
      if (from !== activeRefill.servedBy) continue
      imported += await importRefillEntries(op.entries)
      continue
    }
    if (op.op === 'refillDone') {
      if (!activeRefill.servedBy) await chooseResponder(from, activeRefill)
      if (from === activeRefill.servedBy && !activeRefill.done.includes(from)) {
        activeRefill.done.push(from)
      }
    }
  }
  if (imported > 0) {
    activeRefill.messages += imported
  }
  if (activeRefill.servedBy) {
    clientRefillState.status = 'receiving'
  }
  syncState()
  persistActiveRefill()
  if (activeRefill.servedBy && activeRefill.done.includes(activeRefill.servedBy)) {
    finishClientRefill('done')
  }
  return imported
}

function notifyRefillRequest(from) {
  void (async () => {
    try {
      const { default: i18n } = await import('../i18n')
      const { useNotificationsStore } = await import('../stores/notifications')
      useNotificationsStore().info(
        i18n.global.t('settings.clientRefillIncoming', { client: shortClientId(from) }),
        i18n.global.t('settings.clientSync'),
      )
    } catch { /* notifications are best effort */ }
  })()
}

function notifyRefillSent(from, messages) {
  void (async () => {
    try {
      const { default: i18n } = await import('../i18n')
      const { useNotificationsStore } = await import('../stores/notifications')
      useNotificationsStore().success(
        i18n.global.t('settings.clientRefillSent', {
          client: shortClientId(from),
          messages,
        }),
        i18n.global.t('settings.clientSync'),
      )
    } catch { /* ignore */ }
  })()
}

function notifyRefillError(from, error) {
  void (async () => {
    try {
      const { default: i18n } = await import('../i18n')
      const { useNotificationsStore } = await import('../stores/notifications')
      console.warn('[clientRefill] respond error:', error)
      useNotificationsStore().error(
        i18n.global.t('settings.clientRefillRespondError'),
        i18n.global.t('settings.clientSync'),
      )
    } catch { /* ignore */ }
  })()
}

/** Reset module/local state (tests and logout). */
export function resetClientRefill() {
  activeRefill = null
  drainingRefill = null
  pendingLoaded = false
  respondingRequestId = ''
  for (const timer of controlCleanupTimers) clearTimeout(timer)
  controlCleanupTimers.clear()
  pendingRefillRequests.splice(0)
  clientRefillState.status = 'idle'
  clientRefillState.active = false
  clientRefillState.error = ''
  clientRefillState.messages = 0
  clientRefillState.expected = 0
  clientRefillState.done = 0
  clientRefillState.servedBy = ''
  clientRefillState.responding = ''
  try {
    localStorage.removeItem(ACTIVE_KEY)
    localStorage.removeItem(SERVED_KEY)
    localStorage.removeItem(PENDING_KEY)
    localStorage.removeItem(DRAIN_KEY)
  } catch { /* ignore */ }
}
