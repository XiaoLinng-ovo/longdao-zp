<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { ArrowLeft, Eye, LoaderCircle, RefreshCw, Save, Send, X } from '@lucide/vue'
import { CHANNEL_PUBLICATION_RECRUITMENT_TYPES, CHANNEL_PUBLICATION_EXPERIENCE_LABELS, CHANNEL_PUBLICATION_EXPERIENCE_RULES, CHANNEL_PART_TIME_SETTLEMENTS, CHANNEL_PART_TIME_UNITS, CHANNEL_PART_TIME_DURATIONS, CHANNEL_PART_TIME_PERIODS, CHANNEL_PART_TIME_DAYS, CHANNEL_PART_TIME_SHIFTS, channelPublicationExperienceAllowed, channelPublicationMissingFields, emptyChannelPublicationDetails, parseChannelPublicationContent, type ChannelConnectionRecord, type ChannelLoginView, type ChannelPublicationContent, type ChannelPublicationExecution, type ChannelPublicationWorkspace } from '@smartrecruit-pro/contracts'
import PageHeader from '../../../shared/components/PageHeader.vue'
import { describeApiFailure } from '../../../shared/utils/errorMessage'
import { getWorkspaceContext } from '../../../shared/api/workspace-context'
import { authSession } from '../../auth/session'
import { getPersonalConnection, listPersonalConnections, readPersonalLogin } from '../api'
import { getPublicationExecution, getPublicationWorkspace, savePublicationDraft, startPublicationExecution } from '../publication-api'
import ChannelLoginDialog from '../components/ChannelLoginDialog.vue'
import ChannelPublicationStatusDialog from '../components/ChannelPublicationStatusDialog.vue'
import BossRecruitingWorkbench from '../components/BossRecruitingWorkbench.vue'
import { CHANNEL_PUBLICATION_REPUBLISHABLE_STATES } from '@smartrecruit-pro/contracts'

const route = useRoute(), router = useRouter()
const workspace = ref<ChannelPublicationWorkspace | null>(null)
const connections = ref<ChannelConnectionRecord[]>([])
const selectedId = ref('')
const content = ref<ChannelPublicationContent | null>(null)
const sourceHash = ref('')
const loading = ref(false), saving = ref(false), error = ref(''), notice = ref('')
const baseline = ref('')
const launching = ref(false)
const statusOpen = ref(false)
const workbenchOpen = ref(false), workbenchUsed = ref(false), workbenchBusy = ref(false)
const publication = ref<{ jobId: string; execution: ChannelPublicationExecution; login: ChannelLoginView | null; autoPrepare?: boolean } | null>(null)
const publicationConnection = ref<ChannelConnectionRecord | null>(null)
let generation = 0
const jobId = computed(() => String(route.params.id || ''))
const scope = () => JSON.stringify([authSession.sessionId, authSession.user?.id, authSession.user?.workspaceId, getWorkspaceContext().revision, jobId.value])
const selected = computed(() => connections.value.find(item => item.id === selectedId.value))
const draft = computed(() => workspace.value?.drafts.find(item => item.connectionId === selectedId.value))
const dirty = computed(() => !!content.value && JSON.stringify(content.value) !== baseline.value)
const stale = computed(() => !!workspace.value && sourceHash.value !== workspace.value.source.hash)
const missing = computed(() => content.value ? channelPublicationMissingFields(content.value) : [])
const unavailable = computed(() => !selected.value || ['disabled', 'running'].includes(selected.value.status))
const canSave = computed(() => !!content.value && !!workspace.value && !workspace.value.source.closed && !stale.value && !unavailable.value && !loading.value && !saving.value && !launching.value && !publication.value)
const existingExecution = computed(() => workspace.value?.executions?.find(item => item.connectionId === selectedId.value && !item.supersededAt && !['failed', 'cancelled'].includes(item.state)))
const cliBlocked = computed(() => workspace.value?.submission.transport === 'boss-cli' && workspace.value.executions?.some(item => ['submitting', 'unknown'].includes(item.state)))
const canRepublish = computed(() => !cliBlocked.value && !!existingExecution.value && CHANNEL_PUBLICATION_REPUBLISHABLE_STATES.includes(existingExecution.value.state))
const dismissedNotices = ref<string[]>([])
const pageNotices = computed(() => {
  const task = existingExecution.value
  const messages = [workspace.value?.submission.reason,
    unavailable.value && connections.value.length && !task ? '当前账号已停用或正在执行任务，暂不能保存。' : '',
    task ? executionLabels[task.state] + (task.reason ? '：' + task.reason : '') : '']
  return messages.filter((message): message is string => !!message).map(message => ({ message,
    key: JSON.stringify([jobId.value, selectedId.value, task?.id, task?.revision, message]) }))
    .filter(item => !dismissedNotices.value.includes(item.key))
})
const executionLabels = { opening: '平台启动中', waiting_login: '待登录或填表', needs_attention: '需处理平台提示', awaiting_confirmation: '待确认发布',
  submitting: '提交结果待核对，请勿重复发布', submitted: 'BOSS 已接收提交', pending_review: '平台审核中', published: '已发布', unknown: '提交结果待核对，请勿重复发布', failed: '未提交', cancelled: '已取消' }
const canStart = computed(() => canSave.value && !workbenchBusy.value && !!workspace.value?.submission.enabled && !dirty.value && !!draft.value && !missing.value.length
  && (workspace.value.submission.transport !== 'boss-cli' || selected.value?.bossCliBound === true)
  && workspace.value.source.jdConfirmed && workspace.value.source.specConfirmed && !cliBlocked.value && (!existingExecution.value || canRepublish.value))
const assistantRequested = computed({
  get: () => content.value?.phoneExchangeAssistant === 'requested',
  set: (value: boolean) => { if (content.value) content.value.phoneExchangeAssistant = value ? 'requested' : 'disabled' },
})
const educationLabels = { any: '不限', junior_secondary: '初中', senior_secondary: '高中 / 中专', associate: '大专', bachelor: '本科', master: '硕士', doctorate: '博士' }
const experienceLabels = CHANNEL_PUBLICATION_EXPERIENCE_LABELS
const experienceRule = computed(() => content.value?.recruitmentType ? CHANNEL_PUBLICATION_EXPERIENCE_RULES[content.value.recruitmentType] : null)
function alignExperience() {
  if (!content.value || !experienceRule.value) return
  if (experienceRule.value.fixed) content.value.experience = 'graduate'
  else if (!channelPublicationExperienceAllowed(content.value)) content.value.experience = null
  if (content.value.recruitmentType === 'campus_graduate') content.value.employmentType = 'full_time'
  else if (content.value.recruitmentType === 'internship') content.value.employmentType = 'internship'
  else if (content.value.recruitmentType === 'part_time') content.value.employmentType = 'part_time'
  if (content.value.recruitmentType === 'social_full_time') delete content.value.details
  else if (content.value.recruitmentType && content.value.details?.kind !== content.value.recruitmentType) content.value.details = emptyChannelPublicationDetails(content.value.recruitmentType)
}

function mayDiscard() { return !dirty.value || window.confirm('当前草稿尚未保存，确认放弃本次修改？') }
function restore(id: string) {
  selectedId.value = id
  const saved = workspace.value?.drafts.find(item => item.connectionId === id)
  content.value = workspace.value && id ? JSON.parse(JSON.stringify(saved?.content ?? workspace.value.source.defaults)) : null
  if (content.value && workspace.value) {
    content.value.title = workspace.value.source.title
    content.value.recruitmentType ??= null
    content.value.phoneExchangeAssistant = content.value.phoneExchangeAssistant === 'requested' ? 'requested' : 'disabled'
  }
  sourceHash.value = saved?.sourceHash ?? workspace.value?.source.hash ?? ''
  baseline.value = JSON.stringify(content.value)
  alignExperience()
  error.value = ''; notice.value = ''
}
function selectConnection(event: Event) {
  const element = event.target as HTMLSelectElement
  if (mayDiscard()) restore(element.value)
  else element.value = selectedId.value
}
function updateSalary(event: Event, field: 'salaryMin' | 'salaryMax') {
  if (!content.value) return
  const value = (event.target as HTMLInputElement).value
  content.value[field] = value === '' ? null : Number(value)
}
function detailValue(key: string): any { return content.value?.details && key in content.value.details ? (content.value.details as any)[key] : null }
function setDetail(key: string, value: any) {
  if (!content.value?.details) return
  ;(content.value.details as any)[key] = value === '' ? null : value
}
function resetSalaryForType() {
  if (!content.value) return
  content.value.salaryMonths = ['social_full_time', 'campus_graduate'].includes(content.value.recruitmentType ?? '') ? 12 : null
  content.value.salaryMin = null; content.value.salaryMax = null
}
async function reload(ask = true) {
  if (saving.value || launching.value || publication.value || (ask && !mayDiscard())) return
  const version = ++generation, currentScope = scope(), previousSelection = selectedId.value
  loading.value = true; error.value = ''; notice.value = ''
  workspace.value = null; content.value = null; connections.value = []; selectedId.value = ''; baseline.value = ''
  try {
    const nextWorkspace = await getPublicationWorkspace(jobId.value)
    if (version !== generation || currentScope !== scope()) return
    const accounts: ChannelConnectionRecord[] = [], cursors = new Set<string>()
    let after: string | undefined
    do {
      const page = await listPersonalConnections(after)
      if (version !== generation || currentScope !== scope()) return
      accounts.push(...page.items.filter(item => item.provider === 'boss'))
      after = page.nextCursor ?? undefined
      if (after && cursors.has(after)) throw new Error('渠道账号分页异常，请重试')
      if (after) cursors.add(after)
    } while (after)
    workspace.value = nextWorkspace; connections.value = accounts
    restore(accounts.find(item => item.bossCliBound)?.id ?? (accounts.some(item => item.id === previousSelection) ? previousSelection
      : accounts.find(item => item.status !== 'disabled')?.id ?? accounts[0]?.id ?? ''))
  } catch (cause) {
    if (version === generation && currentScope === scope()) error.value = describeApiFailure(cause, '读取发布草稿失败').message
  } finally { if (version === generation) loading.value = false }
}
async function save() {
  if (!canSave.value || !content.value) return
  const version = generation, currentScope = scope()
  saving.value = true; error.value = ''; notice.value = ''
  try {
    const normalized = parseChannelPublicationContent(content.value)
    const result = await savePublicationDraft(jobId.value, { connectionId: selectedId.value,
      expectedRevision: draft.value?.revision ?? 0, expectedSourceHash: sourceHash.value, content: normalized })
    if (version !== generation || currentScope !== scope() || !workspace.value) return
    workspace.value.drafts = [...workspace.value.drafts.filter(item => item.connectionId !== result.connectionId), result]
    content.value = { ...result.content }; sourceHash.value = result.sourceHash
    baseline.value = JSON.stringify(content.value)
    notice.value = '草稿已保存，尚未向 BOSS 提交'
  } catch (cause) {
    if (version === generation && currentScope === scope()) error.value = cause instanceof Error && cause.message === 'CHANNEL_PUBLICATION_INPUT_INVALID'
      ? '请检查招聘类型对应的经验选项、字段长度与薪资范围，最低月薪不能高于最高月薪，薪资月数需为 12-24。'
      : describeApiFailure(cause, '保存失败，请检查薪资范围与字段内容').message
  } finally { if (version === generation) saving.value = false }
}
function acknowledgeSource() {
  if (!workspace.value || saving.value) return
  sourceHash.value = workspace.value.source.hash
  // A source-only acknowledgement is also an unsaved edit.
  baseline.value = ''
}
async function openExecution(resume = false) {
  if (!selected.value || launching.value || publication.value || workbenchBusy.value || (!resume && !canStart.value)) return
  const previous = !resume && canRepublish.value ? existingExecution.value : undefined
  if (previous && !window.confirm('请先在 BOSS 核对上次发布结果。重新发布可能产生重复岗位，旧任务记录将保留。确认已核对并重新发布？')) return
  const currentScope = scope(), version = generation, account = selected.value
  launching.value = true; error.value = ''
  try {
    let result: { execution: ChannelPublicationExecution; login: ChannelLoginView | null; autoPrepare?: boolean }
    if (resume && existingExecution.value) {
      const execution = await getPublicationExecution(jobId.value, existingExecution.value.id)
      let login: ChannelLoginView | null = null
      if (execution.sessionId) {
        try { login = await readPersonalLogin(account.id, execution.sessionId) } catch { /* The durable result remains available after a runtime restart. */ }
      }
      result = { execution, login }
    } else {
      const revision = workbenchUsed.value ? (await getPersonalConnection(account.id)).revision : account.revision
      if (currentScope !== scope() || version !== generation) return
      result = { ...await startPublicationExecution(jobId.value, { connectionId: account.id, connectionRevision: revision,
        expectedRevision: draft.value!.revision, expectedSourceHash: sourceHash.value,
        ...(previous ? { previous: { id: previous.id, revision: previous.revision, platformChecked: true as const } } : {}) }), autoPrepare: true }
    }
    if (currentScope !== scope() || version !== generation) return
    publicationConnection.value = account
    publication.value = { ...result, jobId: jobId.value }
  } catch (cause) {
    if (currentScope === scope()) {
      error.value = describeApiFailure(cause, '打开平台发布任务失败').message
      launching.value = false
      await reload(false)
    }
  }
  finally { launching.value = false }
}
function closeExecution() { publication.value = null; publicationConnection.value = null; void reload(false) }
watch(selectedId, () => { statusOpen.value = false; workbenchOpen.value = false; workbenchUsed.value = false })
watch(scope, () => { saving.value = false; statusOpen.value = false; publication.value = null; publicationConnection.value = null; void reload(false) }, { immediate: true, flush: 'sync' })
onBeforeRouteLeave(() => !saving.value && !launching.value && !publication.value && mayDiscard())
onBeforeUnmount(() => { generation++ })
</script>

<template>
  <main class="publication-page">
    <PageHeader title="渠道岗位发布" :description="workspace?.source.title || ''">
      <div class="publication-actions">
        <button type="button" class="btn btn-ghost icon-button" aria-label="返回岗位详情" title="返回岗位详情" :disabled="saving" @click="router.push(`/jobs/${encodeURIComponent(jobId)}`)"><ArrowLeft :size="17" /></button>
        <button type="button" class="btn btn-ghost icon-button" aria-label="重新读取发布草稿" title="重新读取发布草稿" :disabled="loading || saving" @click="reload()"><RefreshCw :size="17" /></button>
      </div>
    </PageHeader>
    <p v-if="error" class="publication-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="publication-success" role="status">{{ notice }}</p>
    <div v-if="launching" class="publication-launching" role="status" aria-live="polite" aria-busy="true"><LoaderCircle :size="28" class="publication-spinner" aria-hidden="true" /><p>正在连接 BOSS 发布服务...</p></div>
    <p v-if="loading" role="status">正在读取岗位与渠道账号...</p>
    <template v-else-if="workspace">
      <div class="publication-status"><span class="draft-label">草稿 · 未提交</span><span v-if="draft">版本 {{ draft.revision }}</span><span v-if="dirty">有未保存修改</span></div>
      <p v-if="workspace.source.closed" class="publication-error">岗位已关闭，不能保存发布草稿。</p>
      <div class="publication-account">
        <label for="publication-account">BOSS 渠道账号</label>
        <select id="publication-account" :value="selectedId" :disabled="saving || launching || !!publication || !connections.length" @change="selectConnection">
          <option v-if="!connections.length" value="">暂无个人渠道账号</option>
          <option v-for="item in connections" :key="item.id" :value="item.id">{{ item.label }}{{ item.status === 'disabled' ? '（已停用）' : item.status === 'running' ? '（执行中）' : '' }}</option>
        </select>
        <RouterLink v-if="!connections.length || selected?.status === 'login_required'" to="/channel-connections">{{ connections.length ? '前往登录' : '添加渠道账号' }}</RouterLink>
      </div>
      <div v-if="pageNotices.length" class="publication-notices">
        <div v-for="item in pageNotices" :key="item.key" role="status" class="publication-warning publication-dismissible">
          <span>{{ item.message }}</span>
          <button type="button" class="btn btn-ghost icon-button" aria-label="收起提示" title="收起提示" @click="dismissedNotices.push(item.key)"><X :size="16" /></button>
        </div>
      </div>
      <div v-if="stale" class="publication-warning" role="alert">
        <p>岗位或 JD 已更新，当前展示的是原草稿。请核对下方内容与最新岗位。</p>
        <button type="button" class="btn btn-ghost" :disabled="saving" @click="acknowledgeSource">确认当前岗位版本</button>
      </div>
      <form v-if="content" class="publication-layout" @submit.prevent="save">
        <fieldset :disabled="saving || launching || !!publication || unavailable || workspace.source.closed">
          <legend>发布内容</legend>
          <label for="publication-recruitment-type">招聘类型 *</label>
          <select id="publication-recruitment-type" v-model="content.recruitmentType" class="publication-type" @change="alignExperience(); resetSalaryForType()">
            <option :value="null" disabled>请选择招聘类型</option>
            <option v-for="(label, value) in CHANNEL_PUBLICATION_RECRUITMENT_TYPES" :key="value" :value="value">{{ label }}</option>
          </select>
          <label for="publication-title">职位名称</label><input id="publication-title" :value="content.title" readonly />
          <template v-if="workspace.submission.transport === 'boss-cli'">
            <label for="publication-position-category">BOSS 职位类别</label>
            <input id="publication-position-category" v-model="content.positionCategory" maxlength="200" placeholder="自动匹配" />
          </template>
          <div class="publication-fields">
            <div><label for="publication-salary-min">{{ content.recruitmentType === 'internship' ? '最低日薪（元）' : content.recruitmentType === 'part_time' ? '最低薪资' : '最低月薪（元）' }}</label><input id="publication-salary-min" :value="content.salaryMin" type="number" min="1" max="10000000" step="1" @input="updateSalary($event, 'salaryMin')" /></div>
            <div><label for="publication-salary-max">{{ content.recruitmentType === 'internship' ? '最高日薪（元）' : content.recruitmentType === 'part_time' ? '最高薪资' : '最高月薪（元）' }}</label><input id="publication-salary-max" :value="content.salaryMax" type="number" min="1" max="10000000" step="1" @input="updateSalary($event, 'salaryMax')" /></div>
            <div v-if="content.recruitmentType === 'social_full_time'"><label for="publication-salary-months">薪资月数</label><input id="publication-salary-months" v-model.number="content.salaryMonths" type="number" min="12" max="24" step="1" /></div>
            <div v-if="content.recruitmentType === 'part_time'"><label for="publication-settlement">结算方式</label><select id="publication-settlement" :value="detailValue('settlement') ?? ''" @change="setDetail('settlement', ($event.target as HTMLSelectElement).value)"><option value="" disabled>请选择</option><option v-for="value in CHANNEL_PART_TIME_SETTLEMENTS" :key="value">{{ value }}</option></select></div>
            <div v-if="content.recruitmentType === 'part_time'"><label for="publication-salary-unit">薪资单位</label><select id="publication-salary-unit" :value="detailValue('salaryUnit') ?? ''" @change="setDetail('salaryUnit', ($event.target as HTMLSelectElement).value)"><option value="" disabled>请选择</option><option v-for="value in CHANNEL_PART_TIME_UNITS" :key="value">{{ value }}</option></select></div>
            <div><label for="publication-education">最低学历</label><select id="publication-education" v-model="content.education"><option v-for="(label, value) in educationLabels" :key="value" :value="value">{{ label }}</option></select></div>
            <div><label for="publication-experience">工作经验</label><select id="publication-experience" v-model="content.experience" :disabled="!experienceRule || experienceRule.fixed"><option v-if="!experienceRule || !experienceRule.fixed" :value="null" disabled>{{ experienceRule ? '请选择经验要求' : '请先选择招聘类型' }}</option><option v-for="key in experienceRule?.options ?? []" :key="key" :value="key">{{ experienceLabels[key] }}</option></select></div>
          </div>
          <div v-if="content.recruitmentType === 'campus_graduate'" class="publication-fields">
            <div><label for="publication-graduation-year">毕业时间</label><select id="publication-graduation-year" :value="detailValue('graduationYear') ?? ''" @change="setDetail('graduationYear', ($event.target as HTMLSelectElement).value === 'any' ? 'any' : Number(($event.target as HTMLSelectElement).value))"><option value="" disabled>请选择</option><option value="any">不限</option><option v-for="year in [2025, 2026, 2027, 2028]" :key="year" :value="year">{{ year }}</option></select></div>
            <div><label for="publication-campus-deadline">招聘截止时间（选填）</label><input id="publication-campus-deadline" type="date" :value="detailValue('deadline') ?? ''" @input="setDetail('deadline', ($event.target as HTMLInputElement).value)" /></div>
          </div>
          <div v-if="content.recruitmentType === 'internship'" class="publication-fields">
            <div><label for="publication-internship-months">最少实习月数</label><select id="publication-internship-months" :value="detailValue('minimumMonths') ?? ''" @change="setDetail('minimumMonths', Number(($event.target as HTMLSelectElement).value))"><option value="" disabled>请选择</option><option v-for="value in 12" :key="value" :value="value">{{ value }}个月</option></select></div>
            <div><label for="publication-internship-days">最少周到岗天数</label><select id="publication-internship-days" :value="detailValue('daysPerWeek') ?? ''" @change="setDetail('daysPerWeek', Number(($event.target as HTMLSelectElement).value))"><option value="" disabled>请选择</option><option v-for="value in 7" :key="value" :value="value">{{ value }}天</option></select></div>
          </div>
          <div v-if="content.recruitmentType === 'part_time'" class="publication-fields">
            <div><label for="publication-part-time-duration">工作日期</label><select id="publication-part-time-duration" :value="detailValue('duration') ?? ''" @change="setDetail('duration', ($event.target as HTMLSelectElement).value)"><option value="" disabled>请选择</option><option v-for="value in CHANNEL_PART_TIME_DURATIONS" :key="value">{{ value }}</option></select></div>
            <div><label for="publication-part-time-period">工作时间段</label><select id="publication-part-time-period" :value="detailValue('period') ?? ''" @change="setDetail('period', ($event.target as HTMLSelectElement).value)"><option value="" disabled>请选择</option><option v-for="value in CHANNEL_PART_TIME_PERIODS" :key="value">{{ value }}</option></select></div>
            <div><label for="publication-part-time-days">每周工作天数</label><select id="publication-part-time-days" :value="detailValue('daysPerWeek') ?? ''" @change="setDetail('daysPerWeek', ($event.target as HTMLSelectElement).value)"><option value="" disabled>请选择</option><option v-for="value in CHANNEL_PART_TIME_DAYS" :key="value">{{ value }}</option></select></div>
            <div><label for="publication-part-time-mode">工作时间</label><select id="publication-part-time-mode" :value="detailValue('timeMode') ?? ''" @change="setDetail('timeMode', ($event.target as HTMLSelectElement).value)"><option value="" disabled>请选择</option><option value="不限时间">不限时间</option><option value="按班次">按班次</option><option value="自定义">自定义</option></select></div>
            <div v-if="detailValue('duration') === '自定义'"><label>开始日期</label><input type="date" :value="detailValue('startDate') ?? ''" @input="setDetail('startDate', ($event.target as HTMLInputElement).value)" /><label>结束日期</label><input type="date" :value="detailValue('endDate') ?? ''" @input="setDetail('endDate', ($event.target as HTMLInputElement).value)" /></div>
            <div v-if="detailValue('timeMode') === '按班次'"><label>班次（可多选）</label><div v-for="value in CHANNEL_PART_TIME_SHIFTS" :key="value"><label><input type="checkbox" :checked="detailValue('shifts')?.includes(value)" @change="setDetail('shifts', ($event.target as HTMLInputElement).checked ? [...(detailValue('shifts') ?? []), value] : (detailValue('shifts') ?? []).filter((item: string) => item !== value))" />{{ value }}</label></div></div>
            <div v-if="detailValue('timeMode') === '自定义'"><label>开始时间</label><input type="time" :value="detailValue('startTime') ?? ''" @input="setDetail('startTime', ($event.target as HTMLInputElement).value)" /><label>结束时间</label><input type="time" :value="detailValue('endTime') ?? ''" @input="setDetail('endTime', ($event.target as HTMLInputElement).value)" /></div>
            <div><label for="publication-part-time-deadline">招聘截止时间</label><input id="publication-part-time-deadline" type="date" :value="detailValue('deadline') ?? ''" @change="setDetail('deadline', ($event.target as HTMLInputElement).value)" /></div>
          </div>
          <label for="publication-description">职位描述</label><textarea id="publication-description" v-model="content.description" rows="12" maxlength="5000" />
          <div class="publication-assistant">
            <label class="publication-assistant-option" for="publication-phone-assistant">
              <input id="publication-phone-assistant" v-model="assistantRequested" type="checkbox" aria-describedby="publication-assistant-hint" />
              <span>开启电话交换助手</span>
            </label>
            <p id="publication-assistant-hint">仅已开通对应权益的账号可勾选，无权限请勿勾选。不勾选不影响岗位发布；遇到无权限或付费提示将跳过，不自动购买。</p>
          </div>
        </fieldset>
        <section class="publication-preview" aria-label="发布内容预览">
          <h2>内容预览</h2><h3>{{ content.title || '未填写岗位名称' }}</h3>
          <p class="publication-pay">{{ content.salaryMin ?? '待填' }} - {{ content.salaryMax ?? '待填' }} {{ content.recruitmentType === 'internship' ? '元/天' : content.recruitmentType === 'part_time' ? (detailValue('salaryUnit') || '计薪单位待选') : '元/月' }}<span v-if="content.recruitmentType === 'social_full_time'"> · {{ content.salaryMonths }} 薪</span></p>
          <p>{{ content.recruitmentType ? CHANNEL_PUBLICATION_RECRUITMENT_TYPES[content.recruitmentType] : '待选择招聘类型' }} · {{ educationLabels[content.education] }} · {{ content.experience && content.recruitmentType ? experienceLabels[content.experience] : '待选择经验要求' }}</p>
          <div class="publication-description">{{ content.description || '未填写岗位描述' }}</div>
          <h2>发布条件</h2>
          <ul class="publication-checks">
            <li>{{ workspace.source.jdConfirmed ? 'JD 已确认' : 'JD 尚未确认' }}<span v-if="workspace.source.jdVersion"> · v{{ workspace.source.jdVersion }}</span></li>
            <li>{{ workspace.source.specConfirmed ? '岗位说明书已确认' : '岗位说明书尚未确认' }}</li>
            <li>{{ selected?.status === 'session_saved' || selected?.status === 'ready_idle' ? '登录资料已保存，待执行前检查平台会话' : '需保存平台登录资料' }}</li>
            <li>{{ missing.length ? `待补充：${missing.join('、')}` : '基础发布字段已填写' }}</li>
            <li>{{ workspace.submission.enabled ? '待平台填表与实际内容核对' : '平台发布执行未启用' }}</li>
            <li>{{ assistantRequested ? '电话交换助手：已选择开启，尚未在 BOSS 开启' : '电话交换助手：未选择开启' }}</li>
          </ul>
        </section>
        <footer class="publication-footer">
          <button type="submit" class="btn btn-primary" :disabled="!canSave"><Save :size="16" />{{ saving ? '保存中...' : '保存草稿' }}</button>
          <p v-if="cliBlocked" role="status">该岗位有发布结果待核对，暂不可再次提交。</p>
          <p v-else-if="workspace.submission.transport === 'boss-cli' && !selected?.bossCliBound" role="status">此连接尚未绑定 BOSS 招聘账号。</p>
          <button v-if="existingExecution" type="button" class="btn btn-ghost" :disabled="launching" @click="openExecution(true)"><Send :size="16" />查看发布任务</button>
          <button v-if="!existingExecution || canRepublish" type="button" class="btn btn-ghost" :disabled="!canStart" :title="dirty ? '请先保存草稿' : workspace.submission.reason" @click="openExecution()"><Send :size="16" />{{ launching ? '正在打开平台...' : canRepublish ? '重新发布到 BOSS' : '提交到 BOSS' }}</button>
          <button v-if="existingExecution && selected" type="button" class="btn btn-ghost" :disabled="launching || !!publication" @click="statusOpen = true"><Eye :size="16" />查看当前状态</button>
        </footer>
      </form>
      <div v-if="workspace.submission.transport === 'boss-cli'" class="boss-workbench-entry">
        <button type="button" class="btn btn-ghost" :disabled="!!publication || workbenchBusy" :aria-expanded="workbenchOpen" @click="workbenchOpen = !workbenchOpen">
          {{ workbenchOpen ? '收起 BOSS 招聘工作台' : '打开 BOSS 招聘工作台' }}
        </button>
        <BossRecruitingWorkbench v-if="workbenchOpen && !publication" :key="scope()" :job-id="jobId" :external-writes="workspace.submission.enabled"
          @used="workbenchUsed = true" @busy="workbenchBusy = $event" />
      </div>
    </template>
    <ChannelLoginDialog v-if="publication && publicationConnection" :connection="publicationConnection" :publication="publication" @closed="closeExecution" />
    <ChannelPublicationStatusDialog v-if="statusOpen && existingExecution && selected" :key="existingExecution.id" :job-id="jobId" :connection-id="selected.id" :label="selected.label" :execution="existingExecution" @closed="statusOpen = false" />
  </main>
</template>

<style scoped>
.publication-page { min-width: 0; color: #243340; }
.publication-launching { position: fixed; inset: 0; z-index: 1000; background: rgb(255 255 255 / .94); display: flex; flex-direction: column; gap: 16px; justify-content: center; align-items: center; padding: 24px; text-align: center; }
.publication-spinner { color: #139eaa; animation: publication-spin 1s linear infinite; }
@keyframes publication-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .publication-spinner { animation: none; } }
.publication-actions, .publication-footer { display: flex; align-items: center; gap: 8px; }
.btn { display: inline-flex; gap: 7px; align-items: center; justify-content: center; border-radius: 6px; min-height: 36px; }
.icon-button { width: 36px; height: 36px; padding: 0; flex: 0 0 36px; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.publication-status { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; padding: 12px 0; font-size: 13px; color: #62717d; }
.draft-label { color: #8a5b00; font-weight: 600; }
.publication-warning { background: #fff8df; color: #705500; border-left: 3px solid #c89727; padding: 12px 16px; line-height: 1.7; font-size: 13px; overflow-wrap: anywhere; }
.publication-warning p { margin: 0 0 8px; }
.publication-notices { margin-top: 12px; }
.publication-dismissible { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.publication-dismissible + .publication-dismissible { margin-top: 6px; }
.publication-dismissible span { min-width: 0; }
.publication-error { color: #a32d37; font-size: 13px; line-height: 1.7; overflow-wrap: anywhere; }
.publication-success { color: #16734f; font-size: 13px; }
.publication-account { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 16px 0; border-bottom: 1px solid #dce3e7; }
.publication-account select { max-width: 100%; width: 320px; }
.publication-account label { margin: 0; }
.publication-account a { font-size: 13px; color: #1769a7; }
.publication-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 28px; padding-top: 24px; }
fieldset { margin: 0; padding: 0; border: 0; min-width: 0; }
legend, h2 { font-size: 15px; font-weight: 600; margin: 0 0 18px; padding: 0; }
label { display: block; font-size: 13px; margin: 0 0 7px; }
input, textarea, select { width: 100%; min-width: 0; box-sizing: border-box; border: 1px solid #b8c5cd; border-radius: 5px; padding: 9px 10px; font: inherit; font-size: 14px; background: white; color: #243340; }
input, select { height: 40px; }
textarea { resize: vertical; min-height: 200px; line-height: 1.7; }
fieldset > input { margin-bottom: 18px; }
.publication-type { margin-bottom: 18px; }
input[readonly] { background: #f3f6f7; color: #546570; }
.publication-assistant { margin-top: 18px; font-size: 13px; color: #546570; }
.publication-assistant-option { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; color: #243340; cursor: pointer; }
.publication-assistant-option input { width: 16px; height: 16px; margin: 0; padding: 0; flex: 0 0 16px; accent-color: #1769a7; }
.publication-assistant p { margin: 0; line-height: 1.7; }
.publication-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; margin-bottom: 18px; }
.publication-preview { min-width: 0; padding-left: 28px; border-left: 1px solid #dce3e7; overflow-wrap: anywhere; }
.publication-preview h3 { font-size: 21px; margin: 0 0 12px; line-height: 1.5; }
.publication-preview p { font-size: 13px; line-height: 1.7; color: #546570; }
.publication-preview .publication-pay { color: #b13f33; font-weight: 600; }
.publication-description { white-space: pre-wrap; font-size: 14px; line-height: 1.8; margin: 20px 0 28px; }
.publication-checks { font-size: 13px; line-height: 1.9; margin: 0; padding-left: 20px; color: #546570; }
.publication-footer { grid-column: 1 / -1; border-top: 1px solid #dce3e7; padding: 18px 0; flex-wrap: wrap; }
@media (max-width: 800px) {
  .publication-layout { grid-template-columns: minmax(0, 1fr); gap: 24px; }
  .publication-preview { border-left: 0; border-top: 1px solid #dce3e7; padding: 20px 0 0; }
}
</style>
