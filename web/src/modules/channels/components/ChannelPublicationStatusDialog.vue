<script setup lang="ts">
import { defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Eye, LoaderCircle, RefreshCw, X } from '@lucide/vue'
import type { ChannelLoginView, ChannelPublicationExecution, ChannelPublicationInspection, ChannelPublicationInspectionSession } from '@smartrecruit-pro/contracts'
import { authSession } from '../../auth/session'
import { getWorkspaceContext } from '../../../shared/api/workspace-context'
import { describeApiFailure } from '../../../shared/utils/errorMessage'
import { getPublicationExecution, inspectPublicationExecution, openPublicationInspection } from '../publication-api'
import { stopPersonalLogin } from '../api'

const PlatformDialog = defineAsyncComponent(() => import('./ChannelLoginDialog.vue'))
const platform = ref<ChannelPublicationInspectionSession | null>(null)

const props = defineProps<{ jobId: string; connectionId: string; label: string; execution: ChannelPublicationExecution }>()
const emit = defineEmits<{ closed: [] }>()
const dialog = ref<HTMLDialogElement>()
const execution = ref(props.execution)
const inspection = ref<ChannelPublicationInspection | null>(null)
const inspectionLabels = { not_found: 'BOSS 当前未查到该岗位', candidates_found: 'BOSS 当前同名职位查询结果', matched: '已按提交回执匹配 BOSS 职位',
  login_required: '需要重新登录 BOSS', unavailable: '本次平台核对未完成' }
const frame = ref<ChannelLoginView['frame']>(null)
const busy = ref(false), error = ref(''), frameMessage = ref(''), checkedAt = ref(''), capturedAt = ref('')
const labels = { opening: '平台启动中', waiting_login: '等待登录或填表', needs_attention: '需处理平台提示',
  awaiting_confirmation: '待确认发布，尚未提交', submitting: '提交处理中，结果待核对', submitted: 'BOSS 已接收提交',
  pending_review: '平台审核中', published: '平台已发布', unknown: '无法确认是否发布成功', failed: '未提交', cancelled: '已取消' }
const scope = () => JSON.stringify([authSession.sessionId, authSession.user?.id, authSession.user?.workspaceId, getWorkspaceContext().revision])
const originalScope = scope()
let alive = true
const usable = () => alive && originalScope === scope()
const timestamp = (value: string) => {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '暂无记录' : new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date)
}
async function refresh() {
  if (busy.value || platform.value || !usable()) return
  busy.value = true; error.value = ''; inspection.value = null; frame.value = null; frameMessage.value = ''; capturedAt.value = ''; checkedAt.value = ''
  try {
    let current: ChannelPublicationExecution
    try { current = await getPublicationExecution(props.jobId, props.execution.id) }
    catch (cause) {
      if (usable()) error.value = describeApiFailure(cause, '最新任务状态读取失败，以下为上次记录').message
      return
    }
    if (!usable()) return
    execution.value = current; checkedAt.value = new Date().toISOString()
    if (!['unknown', 'submitted', 'pending_review', 'published'].includes(current.state)) {
      frameMessage.value = '该任务尚未完成提交阶段，暂不能查询发布结果。'; return
    }
    try {
      const result = await inspectPublicationExecution(props.jobId, current.id)
      if (!usable()) return
      inspection.value = result; frame.value = result.frame; capturedAt.value = result.checkedAt
      if (!result.frame) frameMessage.value = '本次未取得平台截图。'
    } catch (cause) {
      if (usable()) error.value = describeApiFailure(cause, '未能完成 BOSS 平台核对，请检查渠道登录和执行器后重试。').message
    }
  } finally { if (alive) busy.value = false }
}
async function openPlatform() {
  if (busy.value || platform.value || !usable()) return
  busy.value = true; error.value = ''
  try {
    const result = await openPublicationInspection(props.jobId, execution.value.id)
    if (!usable()) {
      if (originalScope === scope()) await stopPersonalLogin(result.connection.id, result.login.sessionId)
      return
    }
    inspection.value = result.inspection; frame.value = result.inspection.frame; capturedAt.value = result.inspection.checkedAt
    platform.value = result
    dialog.value?.close()
  } catch (cause) {
    if (usable()) error.value = describeApiFailure(cause, '平台交互窗口打开失败，请重试。').message
  } finally { if (alive) busy.value = false }
}
function closePlatform() {
  platform.value = null
  if (usable()) dialog.value?.showModal()
}
onMounted(() => { dialog.value?.showModal(); void refresh() })
watch(scope, () => { if (!usable()) { frame.value = null; emit('closed') } }, { flush: 'sync' })
onBeforeUnmount(() => { alive = false })
</script>

<template>
  <dialog ref="dialog" class="publication-status-dialog" aria-labelledby="publication-status-title" @cancel.prevent="emit('closed')">
    <header><div><h3 id="publication-status-title">BOSS 发布结果核对</h3><p>{{ label }}</p></div>
      <button type="button" class="status-icon" title="关闭状态窗口" aria-label="关闭状态窗口" @click="emit('closed')"><X :size="20" /></button>
    </header>
    <p v-if="busy" role="status" class="status-loading"><LoaderCircle :size="18" />正在恢复账号，进入 BOSS 职位管理并搜索岗位...</p>
    <p v-if="error" role="alert" class="status-error">{{ error }}</p>
    <section v-if="inspection" aria-label="平台核对结果" class="status-record" role="status">
      <h4>{{ inspection.state === 'matched' ? '已匹配 BOSS 职位，官方审核结论待确认' : '本次发布结果尚未确认' }}<span v-if="inspection.state === 'not_found'">（名称查询未查到记录）</span></h4>
      <p class="status-conclusion-detail">{{ inspectionLabels[inspection.state] }}</p>
      <p>核对岗位：{{ inspection.title }}</p>
      <p v-if="inspection.state === 'candidates_found'">同名结果只是候选，可能是历史职位，不能作为本次提交的发布回执。</p>
      <p v-else>{{ inspection.reason }}</p>
      <dl v-if="execution.snapshot" aria-label="本次提交内容"><template v-for="(value, label) in execution.snapshot.fields" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></template></dl>
      <ul v-if="inspection.evidence.length"><li v-for="item in inspection.evidence" :key="item">{{ item }}</li></ul>
      <p v-if="inspection.state === 'not_found'" class="status-warning">未查到记录不代表提交失败，请勿重复发布，原审计记录不变。</p>
      <p>平台核对时间：{{ timestamp(inspection.checkedAt) }}（北京时间）</p>
    </section>
    <section aria-label="当前平台画面" class="status-platform">
      <h4>本次平台查询画面</h4>
      <button type="button" class="btn" :disabled="busy || !inspection" @click="openPlatform"><LoaderCircle v-if="busy" :size="16" /><Eye v-else :size="16" />{{ busy ? '正在连接平台...' : '进入动态查看' }}</button>
      <template v-if="frame"><p>画面读取于 {{ timestamp(capturedAt) }}（北京时间），不等同于发布成功回执。</p>
        <button type="button" class="status-screen" title="进入动态平台画面" aria-label="进入动态平台画面" :disabled="busy" @click="openPlatform"><img :src="frame.image" alt="本次查询获取的 BOSS 平台画面" :width="frame.width" :height="frame.height" draggable="false" /></button>
      </template>
      <p v-else>{{ busy ? '正在读取平台画面...' : frameMessage || '未取得有效的平台查询结果。' }}</p>
    </section>
    <details class="status-record" aria-label="任务状态记录"><summary>原提交任务记录</summary>
      <h4>{{ labels[execution.state] }}</h4>
      <p v-if="execution.reason">{{ execution.reason }}</p>
      <p v-if="execution.state === 'unknown'" class="status-warning">尚未取得可确认的发布回执，不代表发布失败。请核对 BOSS 职位管理，勿重复发布。</p>
      <dl><dt>任务编号</dt><dd>{{ execution.id }}</dd>
        <dt>记录更新时间</dt><dd>{{ timestamp(execution.updatedAt) }}（北京时间）</dd>
        <template v-if="checkedAt"><dt>本次查询时间</dt><dd>{{ timestamp(checkedAt) }}（北京时间）</dd></template>
      </dl>
    </details>
    <footer><button type="button" class="btn" :disabled="busy || !inspection" @click="openPlatform"><Eye :size="16" />打开平台查看</button>
      <button type="button" class="btn" :disabled="busy" @click="refresh"><RefreshCw :size="16" />重新核对 BOSS</button>
      <button type="button" class="btn" @click="emit('closed')">关闭</button></footer>
  </dialog>
  <PlatformDialog v-if="platform" :connection="platform.connection" :inspection-login="platform.login" @closed="closePlatform" />
</template>

<style scoped>
.publication-status-dialog { width: min(1100px, calc(100vw - 24px)); box-sizing: border-box; max-height: calc(100dvh - 24px); overflow: auto; border: 1px solid #d8e1eb; border-radius: 8px; padding: 20px; color: #243146; }
.publication-status-dialog::backdrop { background: rgb(20 30 42 / .45); }
header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
h3 { font-size: 17px; margin: 0 0 6px; } h4 { font-size: 15px; margin: 0 0 10px; }
p, dl { font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; } p { margin: 8px 0; } header p { color: #5b6575; margin: 0; }
ul, summary { font-size: 13px; line-height: 1.7; } summary { cursor: pointer; margin-bottom: 12px; }
.status-record, .status-platform { border-top: 1px solid #d8e1eb; padding-top: 16px; margin-top: 16px; }
dl { display: grid; grid-template-columns: minmax(80px, 120px) minmax(0, 1fr); gap: 8px 16px; } dt { color: #5b6575; } dd { margin: 0; overflow-wrap: anywhere; }
.status-platform img { display: block; width: 100%; height: auto; aspect-ratio: 8 / 5; border: 1px solid #d8e1eb; box-sizing: border-box; }
.status-screen { display: block; width: 100%; padding: 0; border: 0; background: transparent; cursor: pointer; }
.status-screen:disabled { cursor: wait; }
.status-loading { display: flex; gap: 8px; align-items: center; } .status-error { color: #a32d37; }.status-warning { color: #8a5b00; }
footer { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; margin-top: 16px; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; min-height: 36px; border: 1px solid #d8e1eb; border-radius: 6px; padding: 8px 12px; background: white; color: #243146; cursor: pointer; }
.btn:disabled { opacity: .5; cursor: not-allowed; }.status-icon { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; flex-shrink: 0; border: 1px solid #d8e1eb; background: white; border-radius: 6px; cursor: pointer; color: #38526c; }
@media (max-width: 600px) { .publication-status-dialog { padding: 12px; } dl { grid-template-columns: 90px minmax(0, 1fr); gap: 8px; } }
</style>
