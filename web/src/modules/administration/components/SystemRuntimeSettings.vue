<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Save } from '@lucide/vue'
import { systemSettingFields, systemSettingGroups, validateSystemSetting, validateSystemSettingDependencies } from '@smartrecruit-pro/contracts'
import { updateAdminSettings, type AdminSettings } from '../api'

const props = defineProps<{ settings: AdminSettings; loading?: boolean }>()
const emit = defineEmits<{ saved: [settings: AdminSettings] }>()
const draft = ref<Record<string, unknown>>({})
const original = ref<Record<string, unknown>>({})
const saving = ref(false)
const errors = ref<Record<string, string>>({})
const failure = ref('')
const feedback = ref('')
const form = ref<HTMLFormElement>()
const groups = computed(() => systemSettingGroups.map(group => ({ ...group,
  fields: systemSettingFields.filter(field => field.group === group.id && Object.hasOwn(draft.value, field.key)),
})).filter(group => group.fields.length))
const changedKeys = computed(() => Object.keys(draft.value).filter(key => draft.value[key] !== original.value[key]))
const unsupportedCount = computed(() => Object.keys(props.settings).filter(key => key !== 'recruitment_reports_enabled' && !systemSettingFields.some(field => field.key === key)).length)

function apply(settings: AdminSettings) {
  const values = Object.fromEntries(systemSettingFields.filter(field => Object.hasOwn(settings, field.key)).map(field => [field.key, settings[field.key]]))
  draft.value = { ...values }
  original.value = { ...values }
  errors.value = {}
}
watch(() => props.settings, apply, { immediate: true })

function validate() {
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(draft.value)) {
    const error = validateSystemSetting(key, value)
    if (error) next[key] = error
  }
  Object.assign(next, validateSystemSettingDependencies(draft.value, Object.keys(draft.value)))
  errors.value = next
  return !Object.keys(next).length
}
function edit() {
  feedback.value = ''
  if (Object.keys(errors.value).length) validate()
}
async function save() {
  if (saving.value || props.loading || !changedKeys.value.length) return
  failure.value = ''; feedback.value = ''
  if (!validate()) {
    await nextTick()
    form.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
    return
  }
  saving.value = true
  const keys = [...changedKeys.value]
  try {
    const saved = await updateAdminSettings(Object.fromEntries(keys.map(key => [key, draft.value[key]])))
    apply(saved)
    emit('saved', saved)
    feedback.value = keys.some(key => key.startsWith('runtime.worker.') || key.startsWith('runtime.background.') || ['runtime.question_sheet_poll_interval_ms', 'runtime.ai_audio_global_concurrency'].includes(key))
      ? '系统设置已保存；执行器和后台任务的启动配置需重启对应服务后生效。' : '系统设置已保存。'
  } catch (cause) { failure.value = cause instanceof Error ? cause.message : '保存系统设置失败，请重试' }
  finally { saving.value = false }
}
</script>

<template>
  <form ref="form" class="runtime-settings" novalidate @submit.prevent="save">
    <div class="runtime-heading">
      <h3 class="section-title">系统设置</h3>
      <button class="btn btn-primary runtime-save" type="submit" :disabled="saving || loading || !changedKeys.length"><Save :size="16" />{{ saving ? '保存中...' : '保存设置' }}</button>
    </div>
    <p v-if="loading" role="status">正在读取系统设置...</p>
    <p v-else-if="!groups.length" class="muted">当前没有可编辑的系统设置项。</p>
    <p v-if="failure" class="error-note" role="alert">{{ failure }}</p>
    <p v-if="Object.keys(errors).length" class="error-note" role="alert">保存未提交，请修正标红的配置项。</p>
    <p v-if="feedback" class="success-note" role="status">{{ feedback }}</p>
    <p v-if="unsupportedCount" class="muted" role="status">另有 {{ unsupportedCount }} 项配置暂不支持在此编辑。</p>
    <fieldset v-for="group in groups" :key="group.id" class="runtime-group" :disabled="saving || loading">
      <legend>{{ group.label }}</legend>
      <div class="runtime-grid">
        <div v-for="field in group.fields" :key="field.key" class="runtime-field" :class="{ 'runtime-boolean': field.kind === 'boolean' }">
          <label :for="`runtime-${field.key}`">{{ field.label }}</label>
          <label v-if="field.kind === 'boolean'" class="runtime-switch">
            <input :id="`runtime-${field.key}`" v-model="draft[field.key]" type="checkbox" role="switch" :aria-invalid="!!errors[field.key]" :aria-describedby="errors[field.key] ? `error-${field.key}` : undefined" @change="edit" />
            <span aria-hidden="true" class="runtime-switch-track"></span><span>{{ draft[field.key] === true ? '已开启' : '已关闭' }}</span>
          </label>
          <template v-else>
            <div class="runtime-input">
              <input v-if="field.kind === 'integer'" :id="`runtime-${field.key}`" v-model.number="draft[field.key]" type="number" inputmode="numeric" :min="field.min" :max="field.max" step="1" :aria-invalid="!!errors[field.key]" :aria-describedby="`hint-${field.key}${errors[field.key] ? ' error-' + field.key : ''}`" @input="edit" />
              <input v-else :id="`runtime-${field.key}`" v-model="draft[field.key]" :type="field.kind === 'url' ? 'url' : 'text'" :inputmode="field.kind === 'url' ? 'url' : 'text'" :maxlength="4096" :spellcheck="false" :aria-invalid="!!errors[field.key]" :aria-describedby="field.kind !== 'text' ? `hint-${field.key}${errors[field.key] ? ' error-' + field.key : ''}` : errors[field.key] ? `error-${field.key}` : undefined" @input="edit" />
              <span v-if="field.unit" class="runtime-unit">{{ field.unit }}</span>
            </div>
            <small v-if="field.kind === 'integer'" :id="`hint-${field.key}`">{{ field.min }} 至 {{ field.max }} {{ field.unit }}</small>
            <small v-else-if="field.kind === 'url'" :id="`hint-${field.key}`">HTTP / HTTPS</small>
            <small v-else-if="field.kind === 'emails'" :id="`hint-${field.key}`">邮箱列表（英文逗号分隔）</small>
            <small v-else-if="field.kind === 'organizations'" :id="`hint-${field.key}`">企业 UUID 列表；* 表示全部，空值表示不启用</small>
          </template>
          <small v-if="errors[field.key]" :id="`error-${field.key}`" class="runtime-error">{{ errors[field.key] }}</small>
        </div>
      </div>
    </fieldset>
  </form>
</template>

<style scoped>
.runtime-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 12px; }
.runtime-save { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }
.runtime-group { min-width: 0; margin: 0; padding: 20px 0 24px; border: 0; border-top: 1px solid var(--border, #dce2e8); }
.runtime-group legend { padding: 0 12px 0 0; font-size: 15px; font-weight: 600; }
.runtime-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 20px 24px; }
.runtime-field { min-width: 0; display: flex; flex-direction: column; gap: 8px; font-size: 13px; }
.runtime-field > label:first-child { font-weight: 500; overflow-wrap: anywhere; }
.runtime-field small { color: var(--muted, #64748b); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
.runtime-input { display: flex; align-items: center; gap: 8px; }
.runtime-input input { min-width: 0; width: 100%; height: 38px; padding: 8px 10px; border: 1px solid var(--border, #dce2e8); border-radius: 6px; background: var(--surface, #fff); color: inherit; box-sizing: border-box; font: inherit; }
.runtime-input input[aria-invalid='true'] { border-color: #c62828; }
.runtime-unit { flex-shrink: 0; color: var(--muted, #64748b); }
.runtime-switch { display: flex; align-items: center; gap: 10px; min-height: 38px; position: relative; cursor: pointer; width: fit-content; }
.runtime-switch input { position: absolute; width: 36px; height: 22px; opacity: 0; margin: 0; }
.runtime-switch-track { width: 36px; height: 22px; border-radius: 11px; background: #a7b1be; position: relative; flex-shrink: 0; }
.runtime-switch-track::after { content: ''; position: absolute; top: 3px; left: 3px; width: 16px; height: 16px; background: white; border-radius: 50%; transition: transform 120ms ease; }
.runtime-switch input:checked + .runtime-switch-track { background: #3478ed; }
.runtime-switch input:checked + .runtime-switch-track::after { transform: translateX(14px); }
.runtime-switch input:focus-visible + .runtime-switch-track { outline: 2px solid #3478ed; outline-offset: 3px; }
.runtime-switch input:disabled + .runtime-switch-track { opacity: .5; }
.runtime-field .runtime-error { color: #b42318; }
@media (max-width: 1100px) { .runtime-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 640px) { .runtime-grid { grid-template-columns: minmax(0, 1fr); } .runtime-heading { flex-wrap: wrap; } }
</style>
