<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { LogIn, Send } from '@lucide/vue'
import type { ChannelLoginAction, ChannelLoginView } from '@smartrecruit-pro/contracts'

const props = defineProps<{ disabled: boolean; feedback?: ChannelLoginView['smsFeedback'] }>()
const emit = defineEmits<{ action: [action: ChannelLoginAction] }>()
const phone = ref(''), code = ref(''), consent = ref(false), requested = ref(false), remaining = ref(0)
let timer: ReturnType<typeof setInterval> | undefined
const validPhone = computed(() => /^1[3-9][0-9]{9}$/.test(phone.value))
const submitted = computed(() => props.feedback?.state === 'login_clicked')
function requestCode() {
  if (props.disabled || !validPhone.value || !consent.value || remaining.value || submitted.value) return
  requested.value = true; code.value = ''; remaining.value = 60
  clearInterval(timer)
  const until = Date.now() + 60000
  timer = setInterval(() => { remaining.value = Math.max(0, Math.ceil((until - Date.now()) / 1000)); if (!remaining.value) clearInterval(timer) }, 1000)
  emit('action', { kind: 'sms_request', phone: phone.value, acceptPolicy: true })
}
function login() {
  if (props.disabled || !requested.value || !consent.value || !/^[0-9]{6}$/.test(code.value) || submitted.value) return
  const value = code.value; code.value = ''
  emit('action', { kind: 'sms_login', code: value })
}
onBeforeUnmount(() => { clearInterval(timer); phone.value = ''; code.value = '' })
</script>

<template>
  <section class="sms-login" aria-label="BOSS 短信登录">
    <h4>短信登录</h4>
    <div class="sms-fields">
      <label>手机号<span class="phone-field"><span>+86</span><input v-model="phone" type="tel" inputmode="numeric" autocomplete="tel-national" maxlength="11" :disabled="disabled || requested" aria-label="BOSS 手机号" /></span></label>
      <button type="button" class="btn" :disabled="disabled || !validPhone || !consent || remaining > 0 || submitted" @click="requestCode"><Send :size="16" />{{ remaining ? remaining + ' 秒后重发' : requested ? '重新发送验证码' : '发送验证码' }}</button>
      <form @submit.prevent="login">
        <label>短信验证码<input v-model="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" :disabled="disabled || !requested || submitted" aria-label="BOSS 短信验证码" /></label>
        <button type="submit" class="btn btn-primary" :disabled="disabled || !requested || !consent || !/^[0-9]{6}$/.test(code) || submitted"><LogIn :size="16" />{{ submitted ? '已提交登录' : '验证码登录' }}</button>
      </form>
    </div>
    <label class="sms-consent"><input v-model="consent" type="checkbox" :disabled="disabled || requested" />我已阅读并同意下方 BOSS 页面中的《用户协议》和《隐私政策》，授权本次短信登录</label>
    <p v-if="feedback" role="status" :class="{ 'sms-attention': feedback.state === 'needs_attention' }">{{ feedback.reason }}</p>
  </section>
</template>

<style scoped>
.sms-login { padding: 16px 0; border-top: 1px solid #d8e1eb; }
h4 { margin: 0 0 12px; font-size: 15px; }
.sms-fields { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 12px; }
.sms-fields label { display: grid; gap: 6px; font-size: 13px; min-width: 0; }
.sms-fields input { box-sizing: border-box; width: 180px; max-width: 100%; min-width: 0; height: 38px; border: 1px solid #b6c3d3; border-radius: 6px; padding: 8px; font-size: 14px; }
.phone-field { display: flex; align-items: center; gap: 8px; }
.phone-field > span { color: #5b6575; }
form { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 12px; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 38px; border-radius: 6px; }
.sms-consent { display: flex; align-items: flex-start; gap: 8px; margin-top: 12px; font-size: 12px; line-height: 1.7; }
.sms-consent input { flex-shrink: 0; margin-top: 4px; }
p { font-size: 13px; line-height: 1.7; margin: 10px 0 0; overflow-wrap: anywhere; }
.sms-attention { color: #ad352c; }
@media (max-width: 600px) { .sms-fields > label, form { flex-basis: 100%; }.sms-fields input { width: 100%; }.phone-field { width: 100%; }form label { flex: 1; } }
</style>
