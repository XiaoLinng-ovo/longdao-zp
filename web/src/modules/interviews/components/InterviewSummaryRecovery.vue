<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import { RotateCcw, RefreshCw, Pause, Play, X } from '@lucide/vue'
import { authSession } from '../../auth/session'
import { loadRecoveryBatches, previewRecoveryBatch, updateRecoveryBatch, loadSummaryDiagnostics, type SummaryDiagnostics, type RecoveryFilters, type RecoveryBatch } from '../api/summary'
import { describeApiFailure } from '../../../shared/utils/errorMessage'
const admin = computed(() => authSession.workspaces.some(w => w.id === authSession.user?.workspaceId && w.status === 'active' && w.membershipActive !== false && ['owner','admin'].includes(w.role)))
const open = ref(false)
const panel = ref<HTMLElement | null>(null)
let opener: HTMLElement | null = null
function dialogKey(event: KeyboardEvent) {
 if (event.key === 'Escape') { event.preventDefault(); open.value = false; return }
 if (event.key !== 'Tab') return
 const buttons = Array.from(panel.value?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? [])
 const first = buttons[0], last = buttons.at(-1)
 if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.value)) { event.preventDefault(); last?.focus() }
 else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
}
const busy = ref(false)
const error = ref('')
const batches = ref<RecoveryBatch[]>([])
const diagnostics = ref<SummaryDiagnostics | null>(null)
const fromDate = ref('')
const toDate = ref('')
const failure = ref<NonNullable<RecoveryFilters['failure']> | ''>('')
function filters(): RecoveryFilters {
 const result: RecoveryFilters = {}
 if(fromDate.value) result.from = new Date(fromDate.value+'T00:00:00+08:00').toISOString()
 if(toDate.value) result.to = new Date(Date.parse(toDate.value+'T00:00:00+08:00')+86400000).toISOString()
 if(failure.value) result.failure = failure.value
 return result
}
const metricTotals = computed(() => (diagnostics.value?.stages ?? []).reduce((total,stage) => ({attempts:total.attempts+stage.attempts,failures:total.failures+stage.failures,cacheHits:total.cacheHits+stage.cacheHits}),{attempts:0,failures:0,cacheHits:0}))
const failureLabels = { connection:'连接中断或超时',provider:'通道或服务异常',validation:'模型输出校验失败',budget:'阶段重试预算耗尽',configuration:'模型配置不可用',other:'其他或历史未分类' }
const labels = { preview: '待确认', running: '补跑中', paused: '已暂停', completed: '已完成', waiting: '等待提交', queued: '已提交', ready: '已完成', failed: '失败', skipped: '版本变化，已跳过' }
let timer: ReturnType<typeof setTimeout> | undefined
let version = 0
let disposed = false
async function execute(action: () => Promise<unknown>) {
 if (busy.value) return
 busy.value = true; error.value = ''
 const token = version
 try { await action() } catch (cause) { if (token === version) error.value = describeApiFailure(cause, '补跑操作失败').message }
 finally { if (token === version) busy.value = false }
}
async function refresh() {
 const token = version
 const result = await loadRecoveryBatches()
 const metrics = await loadSummaryDiagnostics()
 if (token === version && !disposed) { batches.value = result; diagnostics.value = metrics }
}
async function preview() {
 const token = version
 await previewRecoveryBatch(filters())
 if (token === version) await refresh()
}
async function change(batch: RecoveryBatch, action: 'confirm' | 'pause' | 'resume') {
 const token = version
 await updateRecoveryBatch(batch.id, action)
 if (token === version) await refresh()
}
function schedule() {
 if (timer) clearTimeout(timer)
 if (!open.value || !admin.value || disposed) return
 timer = setTimeout(async () => {
  if (!busy.value) await execute(refresh)
  schedule()
 }, 10000)
}
watch([open, admin], async () => {
 if (open.value && admin.value) {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  void execute(refresh)
  await nextTick()
  panel.value?.focus()
 } else opener?.focus()
 schedule()
})
watch(() => [authSession.user?.workspaceId, authSession.user?.id, authSession.sessionId], () => { version++; batches.value = []; diagnostics.value = null; fromDate.value = ''; toDate.value = ''; failure.value = ''; busy.value = false; open.value = false; error.value = '' })
onUnmounted(() => { disposed = true; version++; if (timer) clearTimeout(timer) })
</script>

<template>
 <button v-if="admin" class="btn btn-ghost" type="button" @click="open = true"><RotateCcw :size="16" />历史评分补跑</button>
 <Teleport to="body">
  <div v-if="open && admin" class="recovery-overlay" @click.self="open = false">
   <section ref="panel" class="recovery-dialog" role="dialog" aria-modal="true" aria-labelledby="recovery-title" @keydown="dialogKey" tabindex="-1">
    <header><h2 id="recovery-title">历史评分补跑</h2><button class="btn btn-ghost" title="关闭" aria-label="关闭" @click="open = false"><X :size="18" /></button></header>
    <div class="recovery-filters">
      <label>开始日期（北京时间）<input v-model="fromDate" type="date" :max="toDate || undefined" :disabled="busy" /></label>
      <label>结束日期（北京时间）<input v-model="toDate" type="date" :min="fromDate || undefined" :disabled="busy" /></label>
      <label>失败原因<select v-model="failure" :disabled="busy"><option value="">全部原因</option><option value="connection">连接中断或超时</option><option value="provider">通道或服务异常</option><option value="validation">模型输出校验失败</option><option value="budget">阶段重试预算耗尽</option><option value="configuration">模型配置不可用</option><option value="other">其他或历史未分类</option></select></label>
     </div>
     <p v-if="diagnostics" role="status">{{ diagnostics.configuration.message }}（{{ diagnostics.configuration.code }}）</p>
     <p v-if="diagnostics">最近 {{ diagnostics.windowDays }} 天，最多 {{ diagnostics.sessionLimit }} 场：阶段尝试 {{ metricTotals.attempts }}，阶段失败 {{ metricTotals.failures }}，缓存命中 {{ metricTotals.cacheHits }}</p>
     <div class="recovery-actions">
     <button class="btn btn-primary" :disabled="busy" @click="execute(preview)"><RotateCcw :size="16" />预览失败清单</button>
     <button class="btn btn-ghost" title="刷新" aria-label="刷新补跑批次" :disabled="busy" @click="execute(refresh)"><RefreshCw :size="16" /></button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!batches.length && !busy">暂无补跑批次</p>
    <article v-for="batch in batches" :key="batch.id" class="recovery-batch">
     <header><strong>{{ labels[batch.state] }} · {{ batch.items.length }} 场</strong>
      <button v-if="batch.state === 'preview' && batch.items.length" class="btn btn-primary" :disabled="busy" @click="execute(() => change(batch, 'confirm'))"><Play :size="16" />确认补跑</button>
      <button v-if="batch.state === 'running'" class="btn btn-ghost" :disabled="busy" @click="execute(() => change(batch, 'pause'))"><Pause :size="16" />暂停后续提交</button>
      <button v-if="batch.state === 'paused'" class="btn btn-primary" :disabled="busy" @click="execute(() => change(batch, 'resume'))"><Play :size="16" />继续</button>
     </header>
     <p v-if="batch.filters?.from || batch.filters?.to || batch.filters?.failure">筛选：{{ batch.filters.from ? new Date(batch.filters.from).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '不限起始' }} 至 {{ batch.filters.to ? new Date(batch.filters.to).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + '（不含）' : '不限结束' }} · {{ batch.filters.failure ? failureLabels[batch.filters.failure] : '全部原因' }}</p>
      <p v-if="batch.state === 'preview' && batch.items.length">确认后将重新调用 AI，可能产生模型费用；本批最多 100 场，不修改人工面试结论。</p>
     <ul><li v-for="item in batch.items" :key="item.sessionId"><span>{{ item.interviewNo || item.interviewId }} {{ item.title }}</span><span>{{ item.reason === 'BILLING_RECONCILIATION_REQUIRED' ? '计量待核对，已跳过' : labels[item.state] }}</span></li></ul>
    </article>
   </section>
  </div>
 </Teleport>
</template>

<style scoped>
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
.recovery-overlay { position: fixed; inset: 0; z-index: 1000; background: #0006; display: grid; place-items: center; padding: 16px; }
.recovery-dialog { background: #fff; color: #20242a; width: min(760px, 100%); max-height: 85vh; overflow: auto; padding: 20px; border-radius: 8px; }
header, .recovery-actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
h2 { font-size: 20px; margin: 0; }
.recovery-actions { justify-content: flex-start; margin-block: 16px; }
.recovery-batch { border-top: 1px solid #dfe3e8; padding-block: 16px; }
ul { list-style: none; padding: 0; margin-bottom: 0; }
li { display: flex; justify-content: space-between; gap: 16px; padding: 8px 0; border-bottom: 1px solid #eef0f3; font-size: 13px; }
li span { min-width: 0; overflow-wrap: anywhere; }
li span:last-child { max-width: 45%; text-align: right; }
.recovery-filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-top: 16px; }
.recovery-filters label { display: grid; gap: 6px; min-width: 0; font-size: 13px; }
.recovery-filters input, .recovery-filters select { min-width: 0; width: 100%; box-sizing: border-box; height: 36px; padding: 6px 8px; border: 1px solid #cbd1d8; border-radius: 4px; background: #fff; color: #20242a; }
p { font-size: 13px; line-height: 1.6; }
</style>
