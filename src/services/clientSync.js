// Client synchronize: sync several clients (devices) of one address.
//
// The node stores named, append-only, encrypted containers per address
// (request:"client_synchronize", node setting client_synchronize). This module:
//   - keeps a per-browser client id (fm_client_id),
//   - registers it in the client_synchronize container (the client list),
//   - uploads the messages this client received to the other clients'
//     containers (outbound_client_<clientID>),
//   - consumes this client's own container.
//
// All container payloads are encrypted with the user's public key, so only
// clients holding the address's private key can read them.
import { apiService } from './api'
import * as crypto from './crypto'
import { ensurePolicyParams, getPolicyParams } from '../composables/useProtocolPhases'

const CLIENT_ID_KEY = 'fm_client_id'
const KNOWN_CLIENTS_KEY = 'fm_client_sync_known'
const CLIENT_ACKS_KEY = 'fm_client_sync_acks'
const CLIENT_APPENDS_KEY = 'fm_client_sync_appends'
// Bump when the persisted append queue changes shape. Version 1 was a bare
// array of already-encrypted payloads written before part splitting existed:
// such entries may exceed the policy max_message_size and are re-encoded on
// the first send (#391).
const CLIENT_APPENDS_VERSION = 2
// Matches the node's per-request cap for a batched append.
const CLIENT_APPEND_BATCH = 200
// Keep one client_synchronize request reasonably sized.
const CLIENT_APPEND_BATCH_BYTES = 4 * 1024 * 1024
// A part op is still JSON, then JWE/base64; keep the plaintext data well
// below the server's per-payload limit.
const PART_OP = 'part'
const PART_BUFFER_TTL_MS = 10 * 60 * 1000
export const LIST_CONTAINER = 'client_synchronize'
export const CLIENT_CONTAINER_PREFIX = 'outbound_client_'
// Shared, address-wide refill control container: every client reads it
// (without ACK), so a request is one entry instead of one per client.
export const REFILL_CONTROL_CONTAINER = 'client_refill_control'
const partBuffers = new Map()
// Ops waiting for the policy max_message_size. Never guess a limit.
let pendingPolicyOps = []

let syncEnabled = false
let clientId = null
let registered = false
let registerPromise = null
let justRegistered = false
let clientsCache = []
let clientListLoaded = false
// Batched appends and ACKs: one client_synchronize request per poll instead
// of one request per operation and target device.
let pendingAppends = []
let pendingAppendsLoaded = false
let batchDepth = 0
let pendingClientAcks = loadPendingClientAcks()
// Whether the node accepts client_sync_append inside send_receive (stage 2).
// Older nodes do not advertise it, and the client falls back to the dedicated
// client_synchronize append.
let syncAppendSupported = false

function randomId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  } catch { /* ignore */ }
  const bytes = new Uint8Array(16)
  try { globalThis.crypto.getRandomValues(bytes) } catch { /* ignore */ }
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Server max_message_size from the accepted network policy. The node uses
 * policy, not a local config; the client must not invent a limit when the
 * policy has not loaded yet (#391).
 */
export async function policyMaxMessageSize() {
  const read = () => {
    try {
      const params = getPolicyParams()
      const value = parseInt(params?.max_message_size, 10)
      return Number.isFinite(value) && value > 0 ? value : null
    } catch { return null }
  }
  let value = read()
  if (value != null) return value
  await ensurePolicyParams()
  return read()
}

/** Safe plaintext budget for one part op (JWE/base64 adds overhead). */
function partDataBudget(maxMessageSize) {
  if (!Number.isFinite(maxMessageSize) || maxMessageSize <= 0) {
    throw new Error('policy max_message_size is unavailable')
  }
  return Math.max(16 * 1024, Math.floor(maxMessageSize * 0.45))
}

/** UTF-8 length of one code point (avoids encoding every character). */
function utf8Length(code) {
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  if (code < 0x10000) return 3
  return 4
}

/** Split a UTF-8 string without cutting a multi-byte code point. */
function splitUtf8(text, maxBytes) {
  const parts = []
  let start = 0
  let bytes = 0
  for (let index = 0; index < text.length;) {
    const code = text.codePointAt(index)
    const size = utf8Length(code)
    if (bytes + size > maxBytes && index > start) {
      parts.push(text.slice(start, index))
      start = index
      bytes = 0
    }
    bytes += size
    index += code > 0xffff ? 2 : 1
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts
}

/**
 * Split one client-sync op when its JSON exceeds the safe payload budget.
 * Small ops are returned as-is; large ops become `part` ops carrying slices
 * of the original JSON. This keeps each encrypted append below the node's
 * max_message_size (message text, attachments, refill chunks, blog posts).
 */
export function splitClientSyncOp(op, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('policy max_message_size is unavailable')
  }
  let json
  try { json = JSON.stringify(op) } catch { return [op] }
  if (new TextEncoder().encode(json).length <= maxBytes) return [op]
  const chunks = splitUtf8(json, maxBytes)
  const transferId = randomId()
  return chunks.map((data, index) => ({
    op: PART_OP,
    transferId,
    index,
    total: chunks.length,
    data,
  }))
}

/** Reassemble the JSON of a complete part transfer. */
export function joinPartOps(parts) {
  if (!Array.isArray(parts) || parts.length === 0) return null
  const total = Number(parts[0]?.total)
  if (!Number.isFinite(total) || total !== parts.length) return null
  const ordered = [...parts].sort((a, b) => Number(a.index) - Number(b.index))
  if (ordered.some((part, index) => Number(part.index) !== index)) return null
  return JSON.parse(ordered.map(part => String(part.data || '')).join(''))
}

/** Buffer one part; returns the reconstructed op and entry ids when complete. */
function acceptPart(container, op, entryId) {
  const transferId = String(op.transferId || '')
  if (!transferId) return null
  const key = `${container}:${transferId}`
  let state = partBuffers.get(key)
  if (!state) {
    state = {
      total: Number(op.total),
      parts: new Map(),
      ids: new Set(),
      createdAt: Date.now(),
    }
    partBuffers.set(key, state)
  }
  if (!Number.isFinite(state.total) || Number(op.total) !== state.total) return null
  const index = Number(op.index)
  if (!Number.isInteger(index) || index < 0 || index >= state.total) return null
  state.parts.set(index, String(op.data || ''))
  if (entryId != null) state.ids.add(entryId)
  if (state.parts.size < state.total) return null

  const parts = []
  for (let i = 0; i < state.total; i++) {
    if (!state.parts.has(i)) return null
    parts.push({ index: i, total: state.total, data: state.parts.get(i) })
  }
  partBuffers.delete(key)
  try {
    return { op: joinPartOps(parts), ids: [...state.ids] }
  } catch (err) {
    console.warn('[clientSync] part reassembly failed:', err.message)
    return { op: null, ids: [...state.ids] }
  }
}

/** Decrypt entries, reassemble part transfers and return complete ops. */
async function collectContainerOps(entries, container, { ack = true } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const ops = []
  const ids = []
  for (const entry of entries) {
    let op
    try {
      op = await decryptPayload(entry.payload)
    } catch {
      // Undecryptable entry — ACK it so it is not retried forever.
      if (entry.id != null) ids.push(entry.id)
      continue
    }
    if (op?.op === PART_OP) {
      const complete = acceptPart(container, op, entry.id)
      if (!complete) continue // keep the parts unacked until complete
      if (complete.op) ops.push(complete.op)
      ids.push(...complete.ids)
    } else if (op?.op) {
      ops.push(op)
      if (entry.id != null) ids.push(entry.id)
    } else if (entry.id != null) {
      ids.push(entry.id)
    }
  }

  // A missing part must not pin entries forever. Drop and ACK an incomplete
  // transfer after a generous timeout; the next poll can request it again.
  const now = Date.now()
  for (const [key, state] of partBuffers) {
    if (!key.startsWith(`${container}:`)) continue
    if (now - state.createdAt < PART_BUFFER_TTL_MS) continue
    ids.push(...state.ids)
    partBuffers.delete(key)
    console.warn('[clientSync] part transfer timed out:', key)
  }

  if (ack) queueClientContainerAcks(container, ids)
  return ops
}

/** Stable per-browser client id (persisted in localStorage). */
export function getClientId() {
  if (clientId) return clientId
  try {
    clientId = localStorage.getItem(CLIENT_ID_KEY)
    if (!clientId) {
      clientId = randomId()
      localStorage.setItem(CLIENT_ID_KEY, clientId)
    }
  } catch {
    clientId = 'client'
  }
  return clientId
}

/** Remember whether the node has client_synchronize enabled. */
export function setSyncEnabled(enabled) {
  syncEnabled = !!enabled
}

export function isSyncEnabled() {
  return syncEnabled
}

/** Remember whether send_receive can carry client_sync_append. */
export function setSyncAppendSupported(enabled) {
  syncAppendSupported = !!enabled
}

export function isSyncAppendSupported() {
  return syncAppendSupported
}

async function identityStore() {
  const { useIdentityStore } = await import('../stores/identity')
  return useIdentityStore()
}

/**
 * Whether container payloads are additionally encrypted with the user's own key
 * before they are sent to the node (privacy.encryptClientSync, on by default).
 * With it off the node still encrypts the payload with the user's public key.
 */
async function clientSideEncryptionEnabled() {
  try {
    const { useSettingsStore } = await import('../stores/settings')
    return useSettingsStore().privacy?.encryptClientSync !== false
  } catch {
    return true
  }
}

async function encryptPayload(obj) {
  const json = JSON.stringify(obj)
  if (!(await clientSideEncryptionEnabled())) return json
  const identity = await identityStore()
  if (!identity.x25519PublicKey) throw new Error('no user public key')
  const bytes = new TextEncoder().encode(json)
  return crypto.encryptJWE(bytes, identity.x25519PublicKey, identity.mlkemPublicKey)
}

async function decryptPayload(jwe) {
  const identity = await identityStore()
  if (!identity.x25519PrivateKey) throw new Error('no user private key')
  const options = {
    mlkemSecretKey: identity.mlkemSecretKey,
    mlkemPublicKey: identity.mlkemPublicKey,
    x25519PublicKey: identity.x25519PublicKey,
  }
  // The node wraps the client-encrypted payload with the user's public key, so
  // two layers are removed: the node layer and then the client layer.
  const outer = await crypto.decryptJWE(jwe, identity.x25519PrivateKey, options)
  const outerText = new TextDecoder().decode(outer)
  try {
    return JSON.parse(outerText)
  } catch {
    const inner = await crypto.decryptJWE(outerText, identity.x25519PrivateKey, options)
    return JSON.parse(new TextDecoder().decode(inner))
  }
}

async function readContainer(name) {
  const response = await apiService.clientSynchronize({ action: 'read', name })
  return response?.entries || []
}

function loadPendingAppends() {
  try {
    const raw = JSON.parse(localStorage.getItem(CLIENT_APPENDS_KEY) || 'null')
    const legacy = Array.isArray(raw) || raw?.version !== CLIENT_APPENDS_VERSION
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : [])
    return list
      .filter(entry => entry && typeof entry.name === 'string' && typeof entry.payload === 'string')
      .map(entry => ({
        name: entry.name,
        payload: entry.payload,
        legacy: legacy || entry.legacy === true,
      }))
  } catch {
    return []
  }
}

/** Load the persisted queue once, keeping anything queued before loading. */
function ensurePendingAppendsLoaded() {
  if (pendingAppendsLoaded) return
  pendingAppendsLoaded = true
  const stored = loadPendingAppends()
  if (stored.length > 0) pendingAppends = stored.concat(pendingAppends)
}

function savePendingAppends() {
  try {
    localStorage.setItem(CLIENT_APPENDS_KEY, JSON.stringify({
      version: CLIENT_APPENDS_VERSION,
      entries: pendingAppends.map(entry => (entry.legacy
        ? { name: entry.name, payload: entry.payload, legacy: true }
        : { name: entry.name, payload: entry.payload })),
    }))
  } catch { /* ignore */ }
}

function loadPendingClientAcks() {
  try {
    const raw = JSON.parse(localStorage.getItem(CLIENT_ACKS_KEY) || '{}')
    const out = {}
    for (const [name, ids] of Object.entries(raw)) {
      if (!name || !Array.isArray(ids)) continue
      const clean = ids.map(Number).filter(id => Number.isFinite(id))
      if (clean.length > 0) out[name] = clean
    }
    return out
  } catch {
    return {}
  }
}

function savePendingClientAcks() {
  try {
    localStorage.setItem(CLIENT_ACKS_KEY, JSON.stringify(pendingClientAcks))
  } catch { /* ignore */ }
}

/**
 * Queue entries read from this client's own container for the next
 * send_receive. The node accepts them as `client_container_ack` and deletes
 * the entries in the same request as the next poll.
 */
export function queueClientContainerAcks(name, ids) {
  if (!name || !ids || ids.length === 0) return
  const set = new Set(pendingClientAcks[name] || [])
  for (const id of ids) {
    const value = Number(id)
    if (Number.isFinite(value)) set.add(value)
  }
  pendingClientAcks[name] = [...set]
  savePendingClientAcks()
}

/** Take the pending ACKs for the next send_receive request. */
export function takeClientContainerAcks() {
  const acks = Object.entries(pendingClientAcks)
    .map(([name, ids]) => ({ name, ids: [...ids] }))
    .filter(ack => ack.ids.length > 0)
  pendingClientAcks = {}
  savePendingClientAcks()
  return acks
}

/** Put ACKs back when the send_receive request failed. */
export function restoreClientContainerAcks(acks) {
  for (const ack of acks || []) {
    queueClientContainerAcks(ack.name, ack.ids)
  }
}

let prepareAppendsPromise = null

/**
 * Make the persisted append queue sendable under the current policy.
 *
 * Entries are encrypted when they are queued, so a payload that was written
 * before part splitting (or before a policy shrink) cannot be split without
 * decrypting it first. Such entries are decrypted, re-split with the current
 * max_message_size and encrypted again (#391). Returns false when the policy
 * is not loaded yet and a legacy entry is waiting for it.
 */
async function prepareQueuedAppends() {
  if (prepareAppendsPromise) return prepareAppendsPromise
  prepareAppendsPromise = (async () => {
    ensurePendingAppendsLoaded()
    if (pendingAppends.length === 0) return true
    const maxMessageSize = await policyMaxMessageSize()
    if (maxMessageSize == null) {
      // Fresh entries were split when queued; legacy ones must wait.
      return !pendingAppends.some(entry => entry.legacy)
    }
    const needsWork = pendingAppends.some(entry =>
      entry.legacy || entry.payload.length > maxMessageSize)
    if (!needsWork) return true

    const rebuilt = []
    for (const entry of pendingAppends) {
      if (!entry.legacy && entry.payload.length <= maxMessageSize) {
        rebuilt.push(entry)
        continue
      }
      try {
        let op
        try {
          op = JSON.parse(entry.payload)
        } catch {
          op = await decryptPayload(entry.payload)
        }
        // A part op is already a fragment; splitting it again would nest part
        // ops and confuse the receiver.
        if (!op || typeof op !== 'object' || op.op === PART_OP) {
          throw new Error('not a splittable operation')
        }
        const parts = splitClientSyncOp(op, partDataBudget(maxMessageSize))
        for (const part of parts) {
          rebuilt.push({ name: entry.name, payload: await encryptPayload(part) })
        }
      } catch (err) {
        console.warn('[clientSync] dropping unsendable queued append:', entry.name, err.message)
      }
    }
    pendingAppends = rebuilt
    savePendingAppends()
    return true
  })().finally(() => { prepareAppendsPromise = null })
  return prepareAppendsPromise
}

/**
 * Take a prefix of the append queue for the next send_receive. The rest stays
 * queued so one poll never exceeds the client batch limits. Oversized legacy
 * entries are re-encoded first.
 */
export async function takeClientAppends() {
  if (!(await prepareQueuedAppends())) return []
  const entries = []
  let bytes = 0
  while (pendingAppends.length > 0 && entries.length < CLIENT_APPEND_BATCH) {
    const next = pendingAppends[0]
    const size = (next.payload || '').length
    if (entries.length > 0 && bytes + size > CLIENT_APPEND_BATCH_BYTES) break
    pendingAppends.shift()
    entries.push({ name: next.name, payload: next.payload })
    bytes += size
  }
  if (entries.length > 0) savePendingAppends()
  return entries
}

/** Put appends back when the send_receive request failed. */
export function restoreClientAppends(entries) {
  if (!entries || entries.length === 0) return
  ensurePendingAppendsLoaded()
  pendingAppends = entries.concat(pendingAppends)
  savePendingAppends()
}

/**
 * Queue an encrypted op for the next batched append. The payload is encrypted
 * once and reused for every target container of this address.
 */
function enqueueAppend(name, payload) {
  if (!syncEnabled || !name || !payload) return false
  ensurePendingAppendsLoaded()
  pendingAppends.push({ name, payload })
  savePendingAppends()
  return true
}

/** Splits entries by count and by an approximate body-size budget. */
function appendChunks(entries) {
  const chunks = []
  let current = []
  let bytes = 0
  for (const entry of entries) {
    const size = (entry.payload || '').length
    if (current.length > 0 &&
        (current.length >= CLIENT_APPEND_BATCH || bytes + size > CLIENT_APPEND_BATCH_BYTES)) {
      chunks.push(current)
      current = []
      bytes = 0
    }
    current.push(entry)
    bytes += size
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/** Move ops that waited for policy into the encrypted append queue. */
async function flushPendingPolicyOps() {
  if (!syncEnabled || pendingPolicyOps.length === 0) return
  const maxMessageSize = await policyMaxMessageSize()
  if (maxMessageSize == null) return
  const pending = pendingPolicyOps
  pendingPolicyOps = []
  try {
    for (const item of pending) {
      const parts = splitClientSyncOp(item.obj, partDataBudget(maxMessageSize))
      for (const name of item.names) {
        for (const part of parts) {
          enqueueAppend(name, await encryptPayload(part))
        }
      }
    }
  } catch (err) {
    pendingPolicyOps = pending.concat(pendingPolicyOps)
    console.warn('[clientSync] policy-sized append failed:', err.message)
  }
}

/** Send all queued appends in one `client_synchronize` request. */
export async function flushClientAppends() {
  if (!syncEnabled) {
    pendingAppends = []
    pendingPolicyOps = []
    savePendingAppends()
    return 0
  }
  await flushPendingPolicyOps()
  if (!(await prepareQueuedAppends())) return 0
  if (pendingAppends.length === 0) return 0
  const entries = pendingAppends
  pendingAppends = []
  savePendingAppends()
  let sent = 0
  try {
    for (const chunk of appendChunks(entries)) {
      await apiService.clientSynchronize({ action: 'append', entries: chunk })
      sent += chunk.length
    }
    return sent
  } catch (err) {
    // Keep the unsent part of the queue for the next poll; do not lose
    // operations on a flaky network.
    pendingAppends = entries.slice(sent).concat(pendingAppends)
    savePendingAppends()
    console.warn('[clientSync] batch append failed:', err.message)
    return 0
  }
}

/** Start a batch: nested endClientSyncBatch calls flush only at depth 0. */
export function beginClientSyncBatch() {
  batchDepth++
}

/**
 * Finish a batch. The outermost call flushes only when [flush] is true: with
 * embedded appends the queue is kept for the next send_receive instead.
 */
export async function endClientSyncBatch(flush = true) {
  batchDepth = Math.max(0, batchDepth - 1)
  if (batchDepth === 0 && flush) await flushClientAppends()
}

async function appendEntry(name, obj) {
  if (!syncEnabled) return false
  const maxMessageSize = await policyMaxMessageSize()
  if (maxMessageSize == null) {
    // Do not guess 1 MiB when the policy is unavailable; retry after it loads.
    pendingPolicyOps.push({ names: [name], obj })
    return true
  }
  const ops = splitClientSyncOp(obj, partDataBudget(maxMessageSize))
  for (const op of ops) {
    const payload = await encryptPayload(op)
    if (!enqueueAppend(name, payload)) return false
  }
  return true
}

/**
 * Encrypt and send one op immediately instead of persisting it in the append
 * queue. A full mailbox refill produces tens of megabytes of encrypted parts:
 * localStorage cannot hold them (the quota is a few megabytes), so the refill
 * responder must stream the parts to the node in batches (#391).
 */
export async function sendClientSyncOp(name, obj) {
  if (!syncEnabled || !name || !obj) return false
  const maxMessageSize = await policyMaxMessageSize()
  // A refill op can be huge; do not park it in the in-memory/localStorage
  // queue without a policy limit. The caller shows an error and can retry.
  if (maxMessageSize == null) return false
  const entries = []
  for (const op of splitClientSyncOp(obj, partDataBudget(maxMessageSize))) {
    entries.push({ name, payload: await encryptPayload(op) })
  }
  for (const chunk of appendChunks(entries)) {
    await apiService.clientSynchronize({ action: 'append', entries: chunk })
  }
  return true
}

/**
 * Read and decrypt a container without ACKing its entries. Used for shared
 * containers (the client list and refill control) that every device must see.
 */
export async function readContainerOps(name) {
  const entries = await readContainer(name)
  const out = []
  for (const entry of entries) {
    try {
      const op = await decryptPayload(entry.payload)
      if (op?.op) out.push({ id: entry.id, op })
    } catch { /* ignore an entry we cannot decrypt */ }
  }
  return out
}

/**
 * Read the client list: entries {op:"add"|"remove", client} are applied in
 * order, so the result is the set of currently registered clients.
 */
export async function listClients() {
  const entries = await readContainer(LIST_CONTAINER)
  const ops = await collectContainerOps(entries, LIST_CONTAINER, { ack: false })
  const set = new Set()
  for (const op of ops) {
    if (!op?.client) continue
    if (op.op === 'remove') set.delete(op.client)
    else set.add(op.client)
  }
  clientsCache = [...set]
  clientListLoaded = true
  return clientsCache
}

/** Register this client in the list (once per session). */
export async function ensureRegistered() {
  if (!syncEnabled) return clientsCache
  if (registered) return clientsCache
  // Several fetches may run concurrently — register only once.
  if (registerPromise) return registerPromise
  registerPromise = (async () => {
    const id = getClientId()
    // The list may already be known from the send_receive response.
    let clients = clientsCache
    if (!clientListLoaded && clients.length === 0) {
      clients = await listClients()
    }
    if (!clients.includes(id)) {
      await appendEntry(LIST_CONTAINER, { op: 'add', client: id })
      clientsCache = [...clients, id]
      justRegistered = true
    }
    registered = true
    return clientsCache
  })().finally(() => {
    registerPromise = null
  })
  return registerPromise
}

/**
 * Send one operation to every other client's container. Ops used by the app:
 * {op:"message", message} — a message this client received;
 * {op:"sent", message}    — a sent netmail copy;
 * {op:"blog"|"blogPost", ...} / {op:"blogDelete"|"blogPostDelete", id}.
 * Returns the number of uploaded entries.
 */
export async function broadcastOp(op) {
  if (!syncEnabled || !op) return 0
  await ensureRegistered()
  // The client list is refreshed from the send_receive response every poll;
  // fetch it here only when nothing is known yet (e.g. an outbox send between
  // polls right after the start).
  let clients = clientsCache
  if (!clientListLoaded && clients.length === 0) {
    try {
      clients = await listClients()
    } catch (err) {
      console.warn('[clientSync] client list refresh failed:', err.message)
    }
  }
  const me = getClientId()
  const others = clients.filter(id => id && id !== me)
  if (others.length === 0) {
    // A registration append may still be queued.
    if (batchDepth === 0) await flushClientAppends()
    return 0
  }

  const maxMessageSize = await policyMaxMessageSize()
  if (maxMessageSize == null) {
    pendingPolicyOps.push({
      names: others.map(other => CLIENT_CONTAINER_PREFIX + other),
      obj: op,
    })
    if (batchDepth === 0) await flushClientAppends()
    return others.length
  }
  let payloads
  try {
    // Encrypt each (possibly split) part once: the same ciphertext is valid
    // for every target container of this address (the node re-encrypts it
    // with the user's key anyway).
    payloads = await Promise.all(
      splitClientSyncOp(op, partDataBudget(maxMessageSize)).map(encryptPayload),
    )
  } catch (err) {
    console.warn('[clientSync] upload failed:', err.message)
    if (batchDepth === 0) await flushClientAppends()
    return 0
  }
  for (const other of others) {
    for (const payload of payloads) {
      enqueueAppend(CLIENT_CONTAINER_PREFIX + other, payload)
    }
  }
  if (batchDepth === 0) await flushClientAppends()
  return others.length
}

/** Upload the messages received by this client to every other client. */
export async function uploadToOtherClients(messages) {
  if (!syncEnabled || !messages || messages.length === 0) return 0
  beginClientSyncBatch()
  try {
    let uploaded = 0
    for (const message of messages) {
      uploaded += await broadcastOp({ op: 'message', message })
    }
    return uploaded
  } finally {
    await endClientSyncBatch()
  }
}

/**
 * Read this client's own container: returns the ops and ACKs (deletes) the
 * consumed entries.
 */
export async function pollOwnContainer() {
  if (!syncEnabled) return []
  const me = getClientId()
  const name = CLIENT_CONTAINER_PREFIX + me

  let entries = []
  try {
    entries = await readContainer(name)
  } catch (err) {
    console.warn('[clientSync] container read failed:', err.message)
    return []
  }
  if (entries.length === 0) return []

  return collectContainerOps(entries, name)
}

/**
 * Apply the client list entries embedded in a send_receive response (issue
 * #257): the list is refreshed in the poll request itself, no extra read.
 */
export async function applyClientListEntries(entries) {
  if (!Array.isArray(entries)) return clientsCache
  const ops = await collectContainerOps(entries, LIST_CONTAINER, { ack: false })
  const set = new Set()
  for (const op of ops) {
    if (!op?.client) continue
    if (op.op === 'remove') set.delete(op.client)
    else set.add(op.client)
  }
  clientsCache = [...set]
  clientListLoaded = true
  return clientsCache
}

/**
 * Apply this client's own container entries embedded in a send_receive
 * response: decrypt them, ACK the entries and return the ops to process.
 */
export async function applyOwnContainerEntries(name, entries, { ack = true } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return []
  return collectContainerOps(entries, name, { ack })
}

/**
 * Client ids seen for the first time (and remembered in localStorage). Used to
 * share this client's history with a newly joined client.
 */
let checkNewClientsPromise = null

export async function checkNewClients() {
  if (!syncEnabled) return []
  if (checkNewClientsPromise) return checkNewClientsPromise
  checkNewClientsPromise = doCheckNewClients().finally(() => { checkNewClientsPromise = null })
  return checkNewClientsPromise
}

async function doCheckNewClients() {
  // The list comes from the send_receive response; only fetch it when nothing
  // is known yet.
  let clients = clientsCache
  if (!clientListLoaded && clients.length === 0) {
    try {
      clients = await listClients()
    } catch (err) {
      console.warn('[clientSync] client list refresh failed:', err.message)
      return []
    }
  }
  let known = []
  try {
    known = JSON.parse(localStorage.getItem(KNOWN_CLIENTS_KEY) || '[]')
  } catch {
    known = []
  }
  const knownSet = new Set(known)
  const fresh = clients.filter(id => id && !knownSet.has(id))
  if (fresh.length > 0) {
    try {
      localStorage.setItem(KNOWN_CLIENTS_KEY, JSON.stringify([...new Set([...known, ...clients])]))
    } catch { /* ignore */ }
  }
  return fresh
}

/** True once, right after this client registered itself (history upload hook). */
export function consumeJustRegistered() {
  const value = justRegistered
  justRegistered = false
  return value
}

/** Remove this client from the list (best effort, e.g. on logout). */
export async function unregisterSelf() {
  if (!syncEnabled) return
  try {
    await appendEntry(LIST_CONTAINER, { op: 'remove', client: getClientId() })
    await flushClientAppends()
    registered = false
  } catch (err) {
    console.warn('[clientSync] unregister failed:', err.message)
  }
}

/** Reset in-memory state (tests). */
export function resetClientSync() {
  syncEnabled = false
  clientId = null
  registered = false
  registerPromise = null
  justRegistered = false
  clientsCache = []
  clientListLoaded = false
  pendingAppends = []
  pendingAppendsLoaded = false
  batchDepth = 0
  pendingClientAcks = {}
  partBuffers.clear()
  pendingPolicyOps = []
  syncAppendSupported = false
  try {
    localStorage.removeItem(CLIENT_ACKS_KEY)
    localStorage.removeItem(CLIENT_APPENDS_KEY)
  } catch { /* ignore */ }
}
