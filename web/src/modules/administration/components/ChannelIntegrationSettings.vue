<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Save } from '@lucide/vue'
import { getChannelSettings, updateChannelSettings, type ChannelSettings } from '../api'

const settings = ref<ChannelSettings | null>(null)
const loading = ref(true)
const saving = ref(false)
const error = ref('')
const feedback = ref('')
const enabled = ref<Record<string, boolean>>({})
const providers = computed(() => Object.values(settings.value ?? {}).filter(provider => provider.id !== 'official_site'))

function applySettings(next: ChannelSettings) {
  settings.value = next
  enabled.value = Object.fromEntries(Object.values(next).map(provider => [provider.id, provider.enabled]))
}
async function refresh() {
  loading.value = true
  error.value = ''
  try { applySettings(await getChannelSettings()) }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '读取渠道配置失败' }
  finally { loading.value = false }
}
async function save() {
  if (saving.value || loading.value || !settings.value) return
  saving.value = true
  error.value = ''
  feedback.value = ''
  try {
    const patch: Record<string, string> = {}
    for (const provider of providers.value) {
      const field = provider.fields.find(field => field.connectionKey === 'enabled')
      if (field) patch[field.key] = String(Boolean(enabled.value[provider.id]))
    }
    applySettings(await updateChannelSettings(patch))
    feedback.value = '渠道配置已保存'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '保存渠道配置失败' }
  finally { saving.value = false }
}
onMounted(refresh)
</script>

<template>
  <section class="section">
    <div class="section-heading">
      <h3 class="section-title">招聘渠道管理</h3>
      <button class="btn btn-primary" type="button" :disabled="saving || loading || !settings" @click="save"><Save :size="15" />{{ saving ? '保存中...' : '保存渠道配置' }}</button>
    </div>
    <p v-if="loading" class="loading-note" role="status">正在读取招聘渠道配置...</p>
    <p v-if="error" class="error-note" role="alert">{{ error }}</p>
    <p v-if="feedback" class="success-note" role="status">{{ feedback }}</p>
    <div v-if="settings" class="channel-list">
      <div v-for="provider in providers" :key="provider.id" class="channel-row">
        <label :for="'channel-enabled-' + provider.id">{{ provider.name }}</label>
        <label class="channel-switch" :for="'channel-enabled-' + provider.id">
          <input :id="'channel-enabled-' + provider.id" v-model="enabled[provider.id]" type="checkbox" :disabled="saving" :aria-label="'启用' + provider.name" />
          <span>{{ enabled[provider.id] ? '已启用' : '未启用' }}</span>
        </label>
      </div>
    </div>
  </section>
</template>

<style scoped>
.section-heading { display: flex; align-items: center; justify-content: space-between; gap: 14px; }
.section-heading .btn { display: inline-flex; align-items: center; gap: 6px; }
.channel-list { margin-top: 16px; border-top: 1px solid var(--border); }
.channel-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 64px; padding: 12px 0; border-bottom: 1px solid var(--border); font-size: 14px; }
.channel-switch { display: inline-flex; align-items: center; gap: 10px; color: var(--muted, #64748b); font-size: 13px; }
.channel-switch input { width: 16px; height: 16px; margin: 0; accent-color: #3478ed; }
.channel-switch span { min-width: 42px; }
@media (max-width: 480px) { .section-heading { align-items: flex-start; flex-wrap: wrap; } }
</style>
