<template>
  <div v-if="visible" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50" @click.self="$emit('close')">
    <div class="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-3xl w-full mx-4 max-h-[85vh] overflow-y-auto">
      <div class="flex items-center justify-between gap-4 mb-4">
        <h3 class="text-lg font-bold dark:text-white">{{ t('settings.clientContainersTitle') }}</h3>
        <button
          @click="load"
          :disabled="loading"
          class="px-3 py-1.5 border rounded-md text-sm hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700">
          {{ t('settings.clientContainersRefresh') }}
        </button>
      </div>

      <p class="text-xs text-gray-600 dark:text-gray-400 mb-3">
        {{ t('settings.clientContainersDesc') }}
      </p>

      <div v-if="error" class="text-sm text-red-600 mb-3">{{ error }}</div>
      <div v-if="loading" class="text-sm text-gray-500 dark:text-gray-400">{{ t('settings.clientContainersLoading') }}</div>
      <div v-else-if="containers.length === 0" class="text-sm text-gray-500 dark:text-gray-400">
        {{ t('settings.clientContainersEmpty') }}
      </div>

      <div v-else class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead>
            <tr class="text-left border-b dark:border-gray-600 text-gray-500 dark:text-gray-400">
              <th class="py-2 pr-3">{{ t('settings.clientContainersName') }}</th>
              <th class="py-2 pr-3 text-right">{{ t('settings.clientContainersEntries') }}</th>
              <th class="py-2 pr-3 text-right">{{ t('settings.clientContainersSize') }}</th>
              <th class="py-2 pr-3">{{ t('settings.clientContainersOldest') }}</th>
              <th class="py-2 pr-3">{{ t('settings.clientContainersNewest') }}</th>
              <th class="py-2"></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="container in containers" :key="container.name" class="border-b last:border-b-0 dark:border-gray-700">
              <td class="py-2 pr-3 font-mono text-xs break-all dark:text-gray-200">{{ container.name }}</td>
              <td class="py-2 pr-3 text-right dark:text-gray-300">{{ container.entries }}</td>
              <td class="py-2 pr-3 text-right dark:text-gray-300">{{ formatContainerBytes(container.bytes) }}</td>
              <td class="py-2 pr-3 text-xs text-gray-500 dark:text-gray-400">{{ formatDate(container.oldest) }}</td>
              <td class="py-2 pr-3 text-xs text-gray-500 dark:text-gray-400">{{ formatDate(container.newest) }}</td>
              <td class="py-2 text-right">
                <button
                  @click="remove(container)"
                  :disabled="deleting === container.name"
                  class="px-2 py-1 text-xs border border-red-300 text-red-600 rounded hover:bg-red-50 disabled:opacity-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-900/20">
                  {{ deleting === container.name ? t('settings.clientContainersDeleting') : t('settings.clientContainersDelete') }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="flex justify-end mt-5">
        <button @click="$emit('close')" class="px-4 py-2 border rounded-md dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700">
          {{ t('settings.clientContainersClose') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useNotificationsStore } from '../stores/notifications'
import {
  listClientContainers,
  clearClientContainer,
  formatContainerBytes,
  containerWarningKey,
} from '../services/clientContainers'

const props = defineProps({
  visible: { type: Boolean, default: false },
})
const emit = defineEmits(['close'])
const { t } = useI18n()
const notifications = useNotificationsStore()

const containers = ref([])
const loading = ref(false)
const deleting = ref('')
const error = ref('')

function formatDate(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    containers.value = await listClientContainers()
  } catch (err) {
    error.value = err?.message || String(err)
  } finally {
    loading.value = false
  }
}

async function remove(container) {
  const warning = t(`settings.${containerWarningKey(container.name)}`)
  if (!window.confirm(`${t('settings.clientContainersConfirm', { name: container.name })}\n\n${warning}`)) {
    return
  }
  deleting.value = container.name
  error.value = ''
  try {
    const deleted = await clearClientContainer(container.name)
    notifications.success(
      t('settings.clientContainersDeleted', { name: container.name, count: deleted }),
      t('settings.clientContainersTitle'),
    )
    await load()
  } catch (err) {
    error.value = err?.message || String(err)
    notifications.error(error.value, t('settings.clientContainersTitle'))
  } finally {
    deleting.value = ''
  }
}

onMounted(() => {
  if (props.visible) load()
})

watch(() => props.visible, (visible) => {
  if (visible) load()
})
</script>
