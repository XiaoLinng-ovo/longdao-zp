<script setup lang="ts">
import { computed, useId } from 'vue'
import { OFFER_CUSTOM_FIELD_LIMITS } from '@smartrecruit-pro/contracts'
import { customOfferVariableNames } from '../utils/offerContent'
import type { OfferTemplateFields } from '../utils/templateFields'

const props = defineProps<{ modelValue: OfferTemplateFields; content: string }>()
const emit = defineEmits<{ 'update:modelValue': [value: OfferTemplateFields] }>()
const names = computed(() => customOfferVariableNames(props.content))
const fieldId = useId()

function update(name: string, event: Event) {
  emit('update:modelValue', { ...props.modelValue, customFields: {
    ...props.modelValue.customFields, [name]: (event.target as HTMLInputElement).value,
  } })
}
</script>

<template>
  <div v-for="(name, index) in names" :key="name" class="form-field offer-custom-field">
    <label :for="fieldId + '-' + index">{{ name }}</label>
    <input :id="fieldId + '-' + index" type="text" :value="modelValue.customFields?.[name] ?? ''" :maxlength="OFFER_CUSTOM_FIELD_LIMITS.value" :placeholder="'请输入' + name" @input="update(name, $event)" />
  </div>
</template>

<style scoped>
.offer-custom-field { min-width: 0; }
.offer-custom-field label { overflow-wrap: anywhere; }
.offer-custom-field input { box-sizing: border-box; min-width: 0; width: 100%; }
</style>
