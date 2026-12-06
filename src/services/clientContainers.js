// Client synchronize container browser (#394).
//
// The node keeps named, append-only containers per address. The
// client_synchronize API exposes their statistics and can clear one container;
// only the authenticated address is visible.
import { apiService } from './api'

function normalizeContainer(raw) {
  if (!raw || typeof raw !== 'object') return null
  const name = typeof raw.name === 'string' ? raw.name : ''
  if (!name) return null
  return {
    name,
    entries: Number(raw.entries) || 0,
    bytes: Number(raw.bytes) || 0,
    oldest: typeof raw.oldest === 'string' ? raw.oldest : '',
    newest: typeof raw.newest === 'string' ? raw.newest : '',
  }
}

/** List containers of this address with entry counts and sizes. */
export async function listClientContainers() {
  const response = await apiService.clientSynchronize({ action: 'containers' })
  const list = Array.isArray(response?.containers) ? response.containers : []
  return list
    .map(normalizeContainer)
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** Delete every entry of one container; returns the deleted entry count. */
export async function clearClientContainer(name) {
  if (!name) return 0
  const response = await apiService.clientSynchronize({ action: 'clear', name })
  return Number(response?.deleted) || 0
}

/** Human-readable size for the container table. */
export function formatContainerBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * i18n key with the warning shown before deleting a container. The client list
 * and refill control are shared by every device, so deleting them has a
 * different effect from clearing one device's outbound queue.
 */
export function containerWarningKey(name) {
  if (name === 'client_synchronize') return 'clientContainersWarnList'
  if (name === 'client_refill_control') return 'clientContainersWarnControl'
  if (name.startsWith('refill_client_')) return 'clientContainersWarnRefill'
  return 'clientContainersWarnOutbound'
}
