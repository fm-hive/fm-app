// Address aliases learned from a network merge. Signed message payloads keep
// their original addresses; display/search resolve them through this map.
import { useNamesStore } from '../stores/names'
import { useEchoStore } from '../stores/echo'
import { useSettingsStore } from '../stores/settings'
import { keyService } from './keyService'
import * as db from './db'

const ALIAS_KEY = 'fm_address_aliases'

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(ALIAS_KEY) || '[]')
    return Array.isArray(raw) ? raw : []
  } catch { return [] }
}

function save(entries) {
  try { localStorage.setItem(ALIAS_KEY, JSON.stringify(entries)) } catch { /* ignore */ }
}

export function aliasEntries() {
  return load()
}

/** Current address for an old address (or the input when no alias exists). */
export function resolveAddress(address) {
  const value = String(address || '').trim()
  if (!value) return value
  const byOld = new Map(load().map(entry => [entry.old, entry.new]))
  let current = value
  const seen = new Set()
  while (byOld.has(current) && !seen.has(current)) {
    seen.add(current)
    current = byOld.get(current)
  }
  return current
}

/** Current address for a stable key thumbprint, when one is known. */
export function addressForThumbprint(thumbprint) {
  if (!thumbprint) return ''
  const entry = load().find(item => item.thumbprint === thumbprint)
  return entry ? resolveAddress(entry.new) : ''
}

/**
 * Apply a node-provided merge address map. Idempotent: applying the same map
 * twice does not duplicate aliases or rewrite already-updated rows.
 */
export async function applyMergeAddressMap(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 0
  const existing = load()
  const known = new Map(existing.map(entry => [`${entry.old}\u0000${entry.new}`, entry]))
  let fresh = 0
  for (const raw of entries) {
    const entry = {
      thumbprint: String(raw?.thumbprint || ''),
      old: String(raw?.old || '').trim(),
      new: String(raw?.new || '').trim(),
    }
    if (!entry.old || !entry.new || entry.old === entry.new) continue
    const key = `${entry.old}\u0000${entry.new}`
    if (!known.has(key)) {
      known.set(key, entry)
      existing.push(entry)
      fresh++
    }
  }
  if (fresh === 0) return 0
  save(existing)

  const names = useNamesStore()
  const echo = useEchoStore()
  for (const entry of existing) {
    names.renameAddress(entry.old, entry.new)
    keyService.renameAddress(entry.old, entry.new)
    await db.renameAddressInMessages(entry.old, entry.new)
  }
  // In-memory echo messages still carry the old envelope address until reload.
  for (const list of Object.values(echo.messages || {})) {
    for (const msg of list || []) {
      msg.sender_address = resolveAddress(msg.sender_address)
      if (msg.recipient_address) msg.recipient_address = resolveAddress(msg.recipient_address)
    }
  }
  // Notification rules use the address as display/search metadata; matching
  // also uses the stable thumbprint.
  try {
    const settings = useSettingsStore()
    const rules = settings.notifications?.echoRules || {}
    let changed = false
    const byThumb = new Map(existing.filter(e => e.thumbprint).map(e => [e.thumbprint, e]))
    for (const rule of Object.values(rules)) {
      for (const user of rule?.fromUsers || []) {
        const mapped = (user.thumbprint && byThumb.get(user.thumbprint)) ||
          existing.find(e => e.old === user.address)
        if (mapped && mapped.new && user.address !== mapped.new) {
          user.address = mapped.new
          changed = true
        }
      }
    }
    if (changed) await settings.saveSettings()
  } catch (e) {
    console.warn('[addressMap] update notification rules failed', e)
  }
  return fresh
}
