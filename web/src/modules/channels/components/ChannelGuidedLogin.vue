<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { ExternalLink, LoaderCircle, LogIn, QrCode, Send, Smartphone } from '@lucide/vue'
import type { ChannelLoginAction, ChannelLoginView } from '@smartrecruit-pro/contracts'

const props = defineProps<{ view: ChannelLoginView; mode: 'qr' | 'sms' | null; modePending: boolean; busy: boolean; verifying: boolean; pending?: string }>()
const emit = defineEmits<{ select: [mode: 'qr' | 'sms']; action: [action: ChannelLoginAction]; verify: [] }>()
const phone = ref(''), code = ref(''), consent = ref(false), requested = ref(false), remaining = ref(0)
let timer: ReturnType<typeof setInterval> | undefined
const scanRequired = computed(() => props.view.cliLogin === true && props.view.loginSession === 'scan_required')
const scanRunning = computed(() => props.view.cliLogin === true && props.view.loginSession === 'scanning')
const savingCli = computed(() => props.view.cliLogin === true && props.view.loginSession === 'saving')
const blocked = computed(() => props.busy || props.verifying || props.modePending || savingCli.value
  || (props.view.cliLogin === true && props.view.loginSession === 'invalid')
  || ['save_failed', 'saved', 'recovery_required', 'closed'].includes(props.view.state))
const hasFrame = computed(() => props.view.state === 'waiting_login' && !!props.view.frame)
const stage = computed(() => hasFrame.value && props.view.loginFeedback?.state === 'ready' ? props.view.loginFeedback.stage : undefined)
const verificationStatus = computed(() => {
  if (props.view.state === 'save_failed') return '本地保存失败'
  if (props.view.state === 'saved') return props.view.loginVerified ? '已核验并保存' : '未确认平台登录'
  if (stage.value === 'authenticated') return '平台登录已识别，尚未保存'
  if (props.verifying) return '正在核验，尚未确认保存'
  return '平台登录尚未核验成功'
})
const smsReady = computed(() => hasFrame.value && (stage.value === 'sms_ready' || !!props.view.smsFeedback))
const codeStep = computed(() => requested.value && (props.view.smsFeedback?.state === 'awaiting_code' || props.view.smsFeedback?.state === 'needs_attention' || props.view.smsFeedback?.state === 'login_clicked'))
const progress = computed(() => props.view.state === 'save_failed' ? '正在重试保存登录状态，请稍候。' : savingCli.value ? '正在关闭专属窗口并加密保存当前用户的登录凭据，请稍候。' : scanRunning.value ? '已打开专属窗口，请在本机 Chrome 中用 BOSS App 扫码。完成后系统会核验招聘者与公司，再保存到当前用户的连接。' : scanRequired.value ? '仅当前企业下的当前用户可以使用此连接，不会连接到其他用户或桌面浏览器。' : props.verifying ? '正在核验 BOSS 登录并保存状态，请稍候。' : props.modePending || !hasFrame.value ? '正在等待 BOSS 页面加载，请稍候。' : props.pending === 'sms_request' ? '正在填写手机号并请求验证码，请稍候。' : props.pending === 'sms_login' ? '正在提交验证码，请稍候。' : '正在切换登录方式，请稍候。')
function select(value: 'qr' | 'sms') {
  if (blocked.value) return
  if (value !== props.mode) { code.value = ''; requested.value = false }
  emit('select', value)
}
function requestCode() {
  if (blocked.value || !smsReady.value || remaining.value || !/^1[3-9][0-9]{9}$/.test(phone.value) || !consent.value) return
  requested.value = true; code.value = ''; remaining.value = 60
  clearInterval(timer)
  const until = Date.now() + 60000
  timer = setInterval(() => { remaining.value = Math.max(0, Math.ceil((until - Date.now()) / 1000)); if (!remaining.value) clearInterval(timer) }, 1000)
  emit('action', { kind: 'sms_request', phone: phone.value, acceptPolicy: true })
}
function submitCode() {
  if (blocked.value || !smsReady.value || !codeStep.value || !/^[0-9]{6}$/.test(code.value)) return
  const value = code.value; code.value = ''
  emit('action', { kind: 'sms_login', code: value })
}
onBeforeUnmount(() => { clearInterval(timer); phone.value = ''; code.value = '' })
</script>

<template>
  <section class="guided-login" aria-label="选择 BOSS 登录方式" :aria-busy="blocked">
    <p class="verification-status" role="status">{{ scanRequired || scanRunning || savingCli ? 'BOSS 本人扫码授权' : verificationStatus }}</p>
    <template v-if="view.cliLogin === true">
      <p role="status" aria-live="polite" class="cli-login-guidance">{{ progress }}</p>
      <p class="cli-login-privacy">凭据只保存给当前企业中的当前用户；其他企业、其他用户和其他员工的模板/手机登录操作不能调用。请使用 BOSS 官方页面。</p>
      <div class="login-modes">
        <button v-if="scanRequired" type="button" class="btn btn-primary" :disabled="blocked" @click="emit('action', { kind: 'refresh' })"><ExternalLink :size="18" />打开扫码登录</button>
        <button v-else-if="scanRunning" type="button" class="btn btn-primary" :disabled="blocked || props.busy" @click="emit('verify')"><LogIn :size="18" />我已扫码，确认并保存</button>
      </div>
      <p v-if="scanRunning && !props.busy" role="status">还未扫码或需要继续处理页面提示时，请切到专属 Chrome 窗口完成；确认后会再核验一次。</p>
      <p v-if="view.loginFeedback?.state === 'needs_attention'" role="alert">{{ view.loginFeedback.reason }}</p>
    </template>
    <template v-else>
    <div class="login-modes" role="group" aria-label="登录方式">
      <button type="button" class="btn" :aria-pressed="mode === 'qr'" :disabled="blocked" @click="select('qr')"><QrCode :size="18" />二维码登录</button>
      <button type="button" class="btn" :aria-pressed="mode === 'sms'" :disabled="blocked" @click="select('sms')"><Smartphone :size="18" />手机号登录</button>
    </div>
    <div v-if="blocked" class="login-progress" role="status" aria-live="polite"><LoaderCircle class="login-spinner" :size="24" aria-hidden="true" /><span>{{ progress }}</span></div>
    <template v-else>
      <p v-if="view.loginFeedback && (!codeStep || mode === 'qr' || view.loginFeedback.state === 'needs_attention')" role="status">{{ view.loginFeedback.reason }}</p>
      <p v-if="view.smsFeedback && mode === 'sms'" role="status">{{ view.smsFeedback.reason }}</p>
      <form v-if="mode === 'sms' && smsReady && !codeStep" class="login-form" @submit.prevent="requestCode">
        <label>手机号<span class="phone-input"><span>+86</span><input v-model="phone" type="tel" inputmode="numeric" autocomplete="tel-national" maxlength="11" aria-label="BOSS 手机号" :disabled="requested" /></span></label>
        <label class="consent"><input v-model="consent" type="checkbox" :disabled="requested" />我已阅读并同意下方 BOSS 页面中的《用户协议》和《隐私政策》，授权本次短信登录</label>
        <button type="submit" class="btn btn-primary" :disabled="!/^1[3-9][0-9]{9}$/.test(phone) || !consent || remaining > 0"><Send :size="16" />发送验证码</button>
      </form>
      <form v-if="mode === 'sms' && smsReady && codeStep" class="login-form" aria-label="输入短信验证码" @submit.prevent="submitCode">
        <h4>输入短信验证码</h4>
        <label>短信验证码<input v-model="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" aria-label="BOSS 短信验证码" /></label>
        <div class="login-actions"><button type="submit" class="btn btn-primary" :disabled="!/^[0-9]{6}$/.test(code)"><LogIn :size="16" />确认并登录</button><button type="button" class="btn" :disabled="remaining > 0" @click="requestCode"><Send :size="16" />{{ remaining ? remaining + ' 秒后重发' : '重新发送验证码' }}</button></div>
      </form>
      <div v-if="mode === 'qr' && stage === 'qr_ready'" class="login-actions"><button type="button" class="btn btn-primary" @click="emit('verify')"><QrCode :size="18" />已扫码，确认登录</button></div>
      <button v-else-if="stage === 'authenticated' || view.state === 'verification_pending'" type="button" class="btn btn-primary" @click="emit('verify')"><LogIn :size="16" />核验并保存登录</button>
      <button v-else-if="hasFrame && (view.loginFeedback?.state === 'verifying' || view.loginFeedback?.state === 'needs_attention' || (mode === 'sms' && view.smsFeedback?.state === 'login_clicked'))" type="button" class="btn" @click="emit('verify')"><LogIn :size="16" />继续核验登录</button>
      <p v-if="hasFrame && view.loginFeedback?.state === 'needs_attention'" role="status">平台画面可能已登录，但本系统尚未确认登录结果。无需因核验失败而退出平台账号。</p>
      <p v-else-if="mode === 'qr' && !view.loginFeedback && stage !== 'qr_ready' && stage !== 'authenticated'" role="status">尚未取得二维码确认结果。</p>
    </template>
    </template>
  </section>
</template>

<style scoped>
.guided-login { border-block: 1px solid #d8e1eb; padding: 16px 0; }
.cli-login-guidance, .cli-login-privacy { max-width: 640px; margin: 0 0 12px; }
.cli-login-privacy { color: #526172; font-size: 12px; }
.verification-status { margin: 0 0 12px; font-weight: 600; }
.login-modes, .login-actions { display: flex; flex-wrap: wrap; gap: 12px; }
.login-modes { margin-bottom: 16px; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 40px; border-radius: 6px; }
.login-modes [aria-pressed="true"] { border-color: #087e86; background: #e4f6f3; color: #07646b; }
.login-progress { display: flex; align-items: center; gap: 12px; min-height: 100px; font-size: 14px; }
.login-spinner { flex-shrink: 0; animation: login-spin 1s linear infinite; color: #087e86; }
.login-form { display: grid; gap: 14px; max-width: 440px; }
.login-form label { display: grid; gap: 8px; font-size: 14px; }
.phone-input { display: flex; align-items: center; gap: 10px; }
.login-form input:not([type="checkbox"]) { box-sizing: border-box; width: 100%; min-width: 0; height: 40px; padding: 8px; border: 1px solid #b6c3d3; border-radius: 6px; font-size: 15px; }
.login-form .consent { display: flex; align-items: flex-start; font-size: 12px; line-height: 1.7; }
.consent input { flex-shrink: 0; margin-top: 4px; }
h4 { margin: 0; font-size: 16px; }
p { font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
@keyframes login-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .login-spinner { animation: none; } }
</style>
