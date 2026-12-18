<template>
  <div v-if="visible" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50" @click.self="$emit('close')">
    <div class="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-lg w-full mx-4 max-h-[85vh] flex flex-col">
      <div class="flex items-center justify-between mb-4">
        <h3 class="font-bold text-lg dark:text-white">🔔 {{ echoName }} — {{ t('notifications.title') }}</h3>
        <button @click="$emit('close')" class="text-gray-500 hover:text-gray-700 dark:text-gray-400 text-xl leading-none">&times;</button>
      </div>

      <div class="flex-1 overflow-y-auto space-y-3">
        <label class="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
          <input type="checkbox" v-model="rule.enabled" class="rounded text-blue-600" />
          {{ t('notifications.enabledForEcho') }}
        </label>

        <div class="space-y-2 border-t pt-3 dark:border-gray-700">
          <label class="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
            <input type="checkbox" v-model="rule.any" class="rounded text-blue-600" :disabled="!rule.enabled" />
            {{ t('notifications.anyMessage') }}
          </label>
          <label class="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
            <input type="checkbox" v-model="rule.toMe" class="rounded text-blue-600" :disabled="!rule.enabled" />
            {{ t('notifications.toMe') }}
          </label>
          <label class="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
            <input type="checkbox" v-model="rule.myThreads" class="rounded text-blue-600" :disabled="!rule.enabled" />
            {{ t('notifications.myThreads') }}
          </label>
        </div>

        <div class="border-t pt-3 dark:border-gray-700">
          <div class="text-sm font-medium mb-2 dark:text-gray-200">{{ t('notifications.fromUsers') }}</div>
          <div class="flex gap-2">
            <input v-model="addressQuery" @input="updateSuggestions" @keydown.enter.prevent="addTypedAddress"
              :placeholder="t('notifications.addressSearch')"
              class="flex-1 p-2 border rounded dark:bg-gray-700 dark:border-gray-600 dark:text-gray-200 text-sm" />
            <button @click="addTypedAddress" class="px-3 py-1.5 bg-blue-600 text-white rounded text-sm">+</button>
          </div>
          <div v-if="suggestions.length" class="mt-1 max-h-40 overflow-y-auto rounded border dark:border-gray-600">
            <button v-for="item in suggestions" :key="item.address" type="button"
              class="block w-full text-left px-3 py-1.5 text-sm hover:bg-blue-50 dark:hover:bg-blue-900/30"
              @click="addAddress(item)">
              <span class="font-medium dark:text-gray-200">{{ item.name || item.address }}</span>
              <span class="ml-2 text-xs text-gray-500">{{ item.address }}</span>
            </button>
          </div>
          <div v-if="rule.fromUsers.length" class="mt-2 space-y-1">
            <div v-for="(entry, idx) in rule.fromUsers" :key="entry.address"
              class="flex items-center gap-2 text-sm border rounded px-2 py-1 dark:border-gray-700">
              <span class="flex-1 truncate dark:text-gray-200">{{ entry.name || entry.address }} <span class="text-xs text-gray-500">{{ entry.address }}</span></span>
              <button @click="rule.fromUsers.splice(idx, 1)" class="text-red-500">✕</button>
            </div>
          </div>
          <div v-else class="mt-2 text-xs text-gray-500">{{ t('notifications.noUsers') }}</div>
        </div>
      </div>

      <div class="flex justify-end gap-2 pt-4">
        <button @click="$emit('close')" class="px-4 py-2 border rounded dark:border-gray-600 dark:text-gray-300">{{ t('app.cancel') }}</button>
        <button @click="save" class="px-4 py-2 bg-blue-600 text-white rounded">{{ t('app.save') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSettingsStore } from '../stores/settings'
import { useNotificationsStore } from '../stores/notifications'
import { useNamesStore } from '../stores/names'
import { keyService } from '../services/keyService'

const props = defineProps({
  visible: { type: Boolean, default: false },
  echoName: { type: String, default: '' },
})
const emit = defineEmits(['close'])
const { t } = useI18n()
const settings = useSettingsStore()
const notifications = useNotificationsStore()
const names = useNamesStore()

const rule = reactive({ enabled: true, any: false, toMe: true, myThreads: true, fromUsers: [] })
const addressQuery = ref('')
const suggestions = ref([])

watch(() => props.visible, (visible) => {
  if (!visible) return
  const current = settings.notifications?.echoRules?.[props.echoName] || {}
  const defaults = settings.notifications?.defaultRule || {}
  rule.enabled = current.enabled !== false
  rule.any = !!(current.any ?? defaults.any)
  rule.toMe = !!(current.toMe ?? defaults.toMe)
  rule.myThreads = !!(current.myThreads ?? defaults.myThreads)
  rule.fromUsers = (current.fromUsers || []).map(entry => ({ ...entry }))
  addressQuery.value = ''
  suggestions.value = []
}, { immediate: true })

function allContacts() {
  const map = new Map()
  const remember = (address, name) => {
    const addr = String(address || '').trim()
    if (!addr) return
    const current = map.get(addr)
    if (!current || (!current.name && name)) map.set(addr, { address: addr, name: name || current?.name || '' })
  }
  for (const [address, data] of keyService.keyCache.entries()) {
    remember(address, names.currentName(address))
  }
  for (const address of Object.keys(names.byAddress || {})) remember(address, names.currentName(address))
  return [...map.values()]
}

function updateSuggestions() {
  const q = addressQuery.value.trim().toLowerCase()
  if (!q) { suggestions.value = []; return }
  suggestions.value = allContacts().filter(item =>
    item.address.toLowerCase().includes(q) || item.name.toLowerCase().includes(q)
  ).slice(0, 10)
}

function addAddress(item) {
  if (!item?.address) return
  if (!rule.fromUsers.some(entry => entry.address === item.address)) {
    const key = keyService.keyCache.get(item.address)
    rule.fromUsers.push({ address: item.address, name: item.name || '', thumbprint: key?.keyThumbprint || '' })
  }
  addressQuery.value = ''
  suggestions.value = []
}

function addTypedAddress() {
  const raw = addressQuery.value.trim()
  if (!raw) return
  const address = raw.replace(/^@/, '')
  const known = allContacts().find(item => item.address === address)
  addAddress(known || { address, name: '' })
}

async function save() {
  const echoRules = { ...(settings.notifications?.echoRules || {}) }
  echoRules[props.echoName] = {
    enabled: rule.enabled,
    any: rule.any,
    toMe: rule.toMe,
    myThreads: rule.myThreads,
    fromUsers: rule.fromUsers.map(entry => ({ ...entry })),
  }
  try {
    await settings.updateSettings({ notifications: { ...settings.notifications, echoRules } })
    notifications.success(t('notifications.saved'), t('notifications.title'))
    emit('close')
  } catch (err) {
    notifications.error(err.message || String(err), t('notifications.title'))
  }
}
</script>
