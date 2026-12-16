<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, FileDown, FileText, Link2, Mail, MessageSquare, RefreshCw, Search, Send, Unlink2 } from '@lucide/vue'
import { apiClient } from '../../../shared/api'
import { describeApiFailure } from '../../../shared/utils/errorMessage'

interface Job { id: string; title: string; status: string; city: string; salary: string }
interface JobDetail { id: string; title: string; status: string; city: string; salary: string; experience: string; education: string; description: string }
interface Person { id: string; name: string; title: string; education: string; experience: string; hasOnlineResume: boolean; conversation: boolean }
interface Message { id?: string; text: string; incoming: boolean; attachment: boolean; request: boolean; time: number | null }
interface SummaryItem { id: string; unread: number | null; status: string; lastMessage: string; time: string }
interface WorkbenchResult { jobIds?: string[]; page?: number; hasMore?: boolean | null; items?: unknown[]; resume?: string; done?: boolean;
  detail?: JobDetail; messages?: Message[]; nextMessageId?: string | null; batchId?: string }

const props = defineProps<{ jobId: string; externalWrites: boolean }>()
const emit = defineEmits<{ used: []; busy: [busy: boolean] }>()
const busy = ref(false), error = ref(''), notice = ref(''), accountRequired = ref(false)
const mapped = ref<string[]>([]), jobs = ref<Job[]>([]), activeJob = ref(''), jobPage = ref(1), moreJobs = ref<boolean | null>(false)
const jobDetail = ref<JobDetail | null>(null)
const source = ref<'applications' | 'chat' | 'recommendations' | 'candidates'>('applications'), keyword = ref(''), search = ref('')
const candidateFilter = ref({ city: '', experience: '', degree: '', age: '', schoolLevel: '', activeness: '', candidateSource: '', salary: '', select: false })
const people = ref<Person[]>([]), person = ref<Person>(), page = ref(1), more = ref<boolean | null>(false), queried = ref(false)
const view = ref<'messages' | 'resume'>(), messages = ref<Message[]>([]), before = ref<string | null>(null), resume = ref(''), reply = ref(''), greetText = ref('')
const batches = ref<Record<string, string>>({}), summaries = ref<SummaryItem[]>([])
let disposed = false
onBeforeUnmount(() => { disposed = true; emit('busy', false) })

async function call(action: string, body: Record<string, unknown> = {}): Promise<WorkbenchResult | undefined> {
  if (busy.value) return
  busy.value = true; emit('busy', true); error.value = ''; notice.value = ''; accountRequired.value = false
  try {
    const response = await apiClient.postJson<WorkbenchResult>(`/jobs/${encodeURIComponent(props.jobId)}/boss-workbench`, { action, ...body })
    return disposed ? undefined : response.data
  } catch (cause) {
    if (!disposed) {
      const failure = describeApiFailure(cause, 'BOSS 操作未完成')
      error.value = failure.message; accountRequired.value = failure.code === 'BOSS_CLI_LOGIN_REQUIRED'
    }
  } finally { busy.value = false; if (!disposed) { emit('busy', false); if (action !== 'mapped') emit('used') } }
}

onMounted(async () => {
  const data = await call('mapped')
  if (!data) return
  mapped.value = data.jobIds ?? []
  activeJob.value = mapped.value[0] ?? ''
  // BOSS reads start only after an explicit click.
})
async function loadJobs(next = 1) {
  const data = await call('jobs', { page: next })
  if (!data) return
  jobs.value = (data.items ?? []) as Job[]; jobPage.value = next; moreJobs.value = data.hasMore ?? null; jobDetail.value = null
}
async function showJobDetail(job: Job) {
  const data = await call('detail', { externalJobId: job.id })
  if (data?.detail) jobDetail.value = data.detail
}
function clearDetails() { person.value = undefined; view.value = undefined; messages.value = []; before.value = null; resume.value = ''; reply.value = ''; batches.value = {} }
function resetPeople() { people.value = []; queried.value = false; page.value = 1; more.value = false; search.value = ''; summaries.value = []; clearDetails() }
function selectJob(id: string) { activeJob.value = id; greetText.value = ''; resetPeople() }
async function unbind() {
  const title = jobs.value.find(job => job.id === activeJob.value)?.title || activeJob.value
  if (!window.confirm(`解除「${title}」与当前岗位的关联？已导入的简历和申请会保留。`)) return
  const data = await call('unbind', { externalJobId: activeJob.value, confirmed: true })
  if (!data) return
  mapped.value = data.jobIds ?? []; selectJob(mapped.value[0] ?? ''); notice.value = '已解除职位关联'
}
async function bind(job: Job) {
  if (!window.confirm(`将 BOSS 职位「${job.title || job.id}」关联到当前优渥岗位？`)) return
  const data = await call('bind', { externalJobId: job.id, page: jobPage.value, confirmed: true })
  if (!data) return
  mapped.value = data.jobIds ?? []; selectJob(job.id); notice.value = '职位已关联'
}
async function jobStatus(job: Job, action: 'online' | 'offline') {
  const label = action === 'online' ? '上线' : '下线'
  if (!window.confirm(`确认${label} BOSS 职位「${job.title || job.id}」？`)) return
  if ((await call(action, { externalJobId: job.id, page: jobPage.value, confirmed: true }))?.done)
    notice.value = `BOSS 已返回${label}回执。刷新职位列表可核对状态。`
}
function candidateFilterBody() {
  return source.value !== 'candidates' ? {} : Object.fromEntries(Object.entries(candidateFilter.value).filter(([, value]) => value !== '' && value !== false))
}
async function loadPeople(next = 1) {
  const query = next === 1 ? keyword.value.trim() : search.value
  const data = await call('list', { externalJobId: activeJob.value, source: source.value, page: next, keyword: query, ...candidateFilterBody() })
  if (!data) return
  people.value = (data.items ?? []) as Person[]; queried.value = true; page.value = next; more.value = data.hasMore ?? null
  search.value = query; clearDetails()
}
async function loadSummaries() {
  const data = await call('summaries', { externalJobId: activeJob.value, page: 1, labelId: 0, limit: 50 })
  if (data?.items) summaries.value = data.items as SummaryItem[]
}
function summaryName(id: string) { return people.value.find(row => row.id === id)?.name || `候选人 #${id}` }
function target() { return { externalJobId: activeJob.value, source: source.value, page: page.value, keyword: search.value, subject: person.value?.id } }
async function openDetails(row: Person, kind: 'messages' | 'resume') {
  clearDetails(); person.value = row; view.value = kind
  if (kind === 'messages') await readMessages()
  else resume.value = (await call('resume', target()))?.resume ?? ''
}
async function readMessages(older = false) {
  const data = await call('messages', { ...target(), ...(older && before.value ? { before: before.value } : {}) })
  if (!data) return
  before.value = data.nextMessageId ?? null
  const incoming = data.messages ?? []
  messages.value = older ? [...incoming.filter(item => !item.id || !messages.value.some(current => current.id === item.id)), ...messages.value] : incoming
}
async function externalAction(action: 'reply' | 'request' | 'accept', messageId?: string) {
  const targetLabel = person.value?.name || '当前候选人'
  const label = action === 'reply' ? '发送回复' : action === 'request' ? '索要附件简历' : '接受附件简历请求'
  if (!window.confirm(`确认向 BOSS 候选人「${targetLabel}」${label}？`)) return
  const result = await call(action, { ...target(), confirmed: true, ...(messageId ? { messageId } : {}), ...(action === 'reply' ? { message: reply.value } : {}) })
  if (!result?.done) return
  if (action === 'reply') reply.value = ''
  notice.value = `${label}成功。`
}
async function importResume(messageId?: string) {
  if (!window.confirm(`将「${person.value?.name || '当前候选人'}」的${messageId ? '原始附件' : '在线简历'}导入当前岗位并交给优渥分析？`)) return
  const data = await call(messageId ? 'import-attachment' : 'import-online', { ...target(), confirmed: true, ...(messageId ? { messageId } : {}) })
  if (data?.batchId) { batches.value[messageId ?? 'online'] = data.batchId; notice.value = '已进入简历导入批次' }
}
async function greetCandidate(row: Person) {
  if (!greetText.value.trim()) return
  if (!window.confirm(`确认向 BOSS 候选人「${row.name || row.id}」发送首次招呼？`)) return
  const result = await call('greet', { externalJobId: activeJob.value, source: 'recommendations', page: page.value, subject: row.id, message: greetText.value, confirmed: true })
  if (!result?.done) return
  greetText.value = ''; notice.value = '首次招呼已发送。'
}
async function collectCandidate(row: Person) {
  if (!window.confirm(`确认收藏 BOSS 推荐候选人「${row.name || row.id}」？`)) return
  const result = await call('collect', { externalJobId: activeJob.value, source: 'recommendations', page: page.value, subject: row.id, confirmed: true })
  if (result?.done) notice.value = '候选人已收藏。'
}
async function sendLocation() {
  if (!window.confirm(`确认向 BOSS 候选人「${person.value?.name || '当前候选人'}」发送当前岗位的工作地点？`)) return
  const result = await call('location', { ...target(), confirmed: true })
  if (result?.done) notice.value = '工作地点已发送。'
}
async function exchangeContact(exchangeType: 'phone' | 'wechat') {
  const label = exchangeType === 'phone' ? '手机号' : '微信'
  if (!window.confirm(`确认向 BOSS 候选人「${person.value?.name || '当前候选人'}」请求交换${label}？`)) return
  const result = await call('exchange', { ...target(), exchangeType, confirmed: true })
  if (result?.done) notice.value = `已发送交换${label}请求。`
}
const timeLabel = (time: number | null) => time && time > 0 && time < 8.64e15 ? new Date(time).toLocaleString('zh-CN') : ''
</script>

<template>
  <section class="boss-workbench" aria-label="BOSS 招聘工作台" :aria-busy="busy">
    <header class="boss-toolbar">
      <h2>BOSS 招聘工作台</h2>
      <button class="btn btn-ghost" type="button" :disabled="busy" @click="loadJobs()"><RefreshCw :size="16" />读取 BOSS 职位</button>
      <RouterLink v-if="accountRequired" to="/channel-connections">前往招聘渠道登录</RouterLink>
    </header>
    <p v-if="busy" role="status">正在连接 BOSS…</p>
    <p v-if="error" class="boss-error" role="alert">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <div v-if="jobs.length || jobPage > 1" class="boss-job-list">
      <ul class="boss-list">
        <li v-for="job in jobs" :key="job.id">
          <div><strong>{{ job.title || job.id }}</strong><small>{{ [job.status, job.city, job.salary].filter(Boolean).join(' · ') }}</small></div>
          <div class="boss-actions">
            <button class="btn btn-ghost" type="button" :disabled="busy" @click="showJobDetail(job)"><FileText :size="15" />详情</button>
            <button v-if="!mapped.includes(job.id)" class="btn btn-ghost" type="button" :disabled="busy" @click="bind(job)"><Link2 :size="15" />关联</button>
            <template v-else>
              <button class="btn btn-ghost" type="button" :disabled="busy || activeJob === job.id" @click="selectJob(job.id)">{{ activeJob === job.id ? '当前职位' : '查看候选人' }}</button>
              <button v-if="externalWrites" class="btn btn-ghost boss-icon" type="button" :disabled="busy" title="上线职位" aria-label="上线职位" @click="jobStatus(job, 'online')"><ArrowUp :size="16" /></button>
              <button v-if="externalWrites" class="btn btn-ghost boss-icon" type="button" :disabled="busy" title="下线职位" aria-label="下线职位" @click="jobStatus(job, 'offline')"><ArrowDown :size="16" /></button>
            </template>
          </div>
        </li>
      </ul>
      <div class="boss-actions boss-pagination">
        <button class="btn btn-ghost boss-icon" type="button" aria-label="上一页职位" :disabled="busy || jobPage === 1" @click="loadJobs(jobPage - 1)"><ChevronLeft :size="16" /></button>
        <span>第 {{ jobPage }} 页</span>
        <button class="btn btn-ghost boss-icon" type="button" aria-label="下一页职位" :disabled="busy || moreJobs === false || !jobs.length" @click="loadJobs(jobPage + 1)"><ChevronRight :size="16" /></button>
      </div>
      <section v-if="jobDetail" class="boss-detail" aria-label="BOSS 职位详情">
        <h3>BOSS 职位详情</h3>
        <p><strong>{{ jobDetail.title || jobDetail.id }}</strong> {{ [jobDetail.status, jobDetail.city, jobDetail.salary, jobDetail.experience, jobDetail.education].filter(Boolean).join(' · ') }}</p>
        <div class="boss-resume">{{ jobDetail.description || '暂无职位描述' }}</div>
      </section>
    </div>
    <p v-if="!mapped.length && !busy && !error && !jobs.length">暂无已关联的 BOSS 职位。</p>
    <template v-if="activeJob">
      <form class="boss-toolbar" @submit.prevent="loadPeople()">
        <label>已关联职位 <select :value="activeJob" :disabled="busy" @change="selectJob(($event.target as HTMLSelectElement).value)">
          <option v-for="id in mapped" :key="id" :value="id">{{ jobs.find(job => job.id === id)?.title || id }}</option>
        </select></label>
        <button class="btn btn-ghost boss-icon" type="button" :disabled="busy" title="解除职位关联" aria-label="解除职位关联" @click="unbind()"><Unlink2 :size="16" /></button>
        <label>候选人来源 <select v-model="source" :disabled="busy" @change="resetPeople()">
          <option value="applications">投递与沟通</option><option value="chat">沟通列表</option><option value="recommendations">职位推荐</option><option value="candidates">候选人搜索</option>
        </select></label>
        <input v-if="source === 'candidates'" v-model="keyword" maxlength="100" aria-label="候选人关键词" placeholder="候选人关键词" :disabled="busy" />
        <input v-if="source === 'recommendations' && externalWrites" v-model="greetText" maxlength="1000" aria-label="首次招呼内容" placeholder="首次招呼内容" :disabled="busy" />
        <button class="btn btn-ghost" type="submit" :disabled="busy || (source === 'candidates' && !keyword.trim())"><Search :size="16" />查询</button>
      </form>
      <div v-if="source === 'candidates'" class="boss-filter-grid" aria-label="候选人高级筛选">
        <label>城市代码<input v-model="candidateFilter.city" type="text" maxlength="64" aria-label="城市代码" placeholder="如 101020100" :disabled="busy" /></label>
        <label>经验编码<input v-model="candidateFilter.experience" type="text" maxlength="64" aria-label="经验编码" placeholder="如 -3,-3" :disabled="busy" /></label>
        <label>学历编码<input v-model="candidateFilter.degree" type="text" maxlength="64" aria-label="学历编码" placeholder="如 201,201" :disabled="busy" /></label>
        <label>年龄范围<input v-model="candidateFilter.age" type="text" maxlength="64" aria-label="年龄范围" placeholder="如 20,25" :disabled="busy" /></label>
        <label>学校层次<input v-model="candidateFilter.schoolLevel" type="text" maxlength="64" aria-label="学校层次" placeholder="如 1101" :disabled="busy" /></label>
        <label>活跃度<input v-model="candidateFilter.activeness" type="text" maxlength="64" aria-label="活跃度" placeholder="如 2" :disabled="busy" /></label>
        <label>来源编码<input v-model="candidateFilter.candidateSource" type="text" maxlength="64" aria-label="来源编码" placeholder="默认 4" :disabled="busy" /></label>
        <label>薪资范围<input v-model="candidateFilter.salary" type="text" maxlength="64" aria-label="薪资范围" placeholder="如 -1,3" :disabled="busy" /></label>
        <label class="boss-check"><input v-model="candidateFilter.select" type="checkbox" :disabled="busy" />仅显示可选候选人</label>
      </div>
      <div v-if="source === 'applications' || source === 'chat'" class="boss-actions">
        <button class="btn btn-ghost" type="button" :disabled="busy" @click="loadSummaries()"><RefreshCw :size="15" />最近消息摘要</button>
        <button v-if="summaries.length" class="btn btn-ghost" type="button" :disabled="busy" @click="summaries = []">收起摘要</button>
      </div>
      <section v-if="summaries.length" class="boss-summary" aria-label="最近消息摘要">
        <h3>最近消息摘要</h3>
        <ul class="boss-list">
          <li v-for="item in summaries" :key="item.id">
            <div><strong>{{ summaryName(item.id) }}</strong><small>{{ [item.status, item.time].filter(Boolean).join(' · ') }}</small></div>
            <div>{{ item.unread ? `未读 ${item.unread}` : '' }} {{ item.lastMessage || '暂无文本消息' }}</div>
          </li>
        </ul>
      </section>
      <p v-if="queried && !people.length && !busy">BOSS 本页未返回候选人。</p>
      <div v-if="queried" class="boss-search-results" :class="{ 'boss-has-detail': person }">
        <div>
          <ul class="boss-list">
            <li v-for="row in people" :key="row.id" :class="{ 'boss-selected': person?.id === row.id }">
              <div><strong>{{ row.name || '未提供姓名' }}</strong><small>{{ [row.title, row.education, row.experience].filter(Boolean).join(' · ') }}</small></div>
              <div class="boss-actions">
                <button v-if="source === 'recommendations' && externalWrites" class="btn btn-ghost" type="button" :disabled="busy || !greetText.trim()" @click="greetCandidate(row)"><Send :size="15" />打招呼</button>
                <button v-if="source === 'recommendations' && externalWrites" class="btn btn-ghost" type="button" :disabled="busy" @click="collectCandidate(row)"><Link2 :size="15" />收藏</button>
                <button v-if="row.conversation" class="btn btn-ghost" type="button" :disabled="busy" @click="openDetails(row, 'messages')"><MessageSquare :size="15" />会话</button>
                <button v-if="row.hasOnlineResume || row.conversation" class="btn btn-ghost" type="button" :disabled="busy" @click="openDetails(row, 'resume')"><FileText :size="15" />在线简历</button>
              </div>
            </li>
          </ul>
          <div class="boss-actions boss-pagination">
            <button class="btn btn-ghost boss-icon" type="button" aria-label="上一页候选人" :disabled="busy || page === 1" @click="loadPeople(page - 1)"><ChevronLeft :size="16" /></button>
            <span>第 {{ page }} 页</span>
            <button class="btn btn-ghost boss-icon" type="button" aria-label="下一页候选人" :disabled="busy || more === false || !people.length" @click="loadPeople(page + 1)"><ChevronRight :size="16" /></button>
          </div>
        </div>
        <section v-if="person" class="boss-detail" :aria-label="person.name || '候选人详情'">
          <h3>{{ person.name || '候选人' }} · {{ view === 'resume' ? '在线简历' : '会话' }}</h3>
          <template v-if="view === 'resume' && resume">
            <div class="boss-resume">{{ resume }}</div>
            <RouterLink v-if="batches.online" :to="{ name: 'resume-import-detail', params: { id: batches.online } }">查看导入批次</RouterLink>
            <button v-else class="btn btn-ghost" type="button" :disabled="busy" @click="importResume()"><FileDown :size="16" />导入在线简历</button>
          </template>
          <template v-if="view === 'messages'">
            <div class="boss-actions">
              <button class="btn btn-ghost" type="button" :disabled="busy" @click="readMessages()"><RefreshCw :size="15" />刷新消息</button>
              <button v-if="externalWrites" class="btn btn-ghost" type="button" :disabled="busy" @click="externalAction('request')"><Mail :size="15" />索要附件</button>
              <button v-if="externalWrites" class="btn btn-ghost" type="button" :disabled="busy" @click="sendLocation()"><Mail :size="15" />发送地点</button>
              <button v-if="externalWrites" class="btn btn-ghost" type="button" :disabled="busy" @click="exchangeContact('phone')"><Link2 :size="15" />换手机号</button>
              <button v-if="externalWrites" class="btn btn-ghost" type="button" :disabled="busy" @click="exchangeContact('wechat')"><Link2 :size="15" />换微信</button>
              <button v-if="before" class="btn btn-ghost" type="button" :disabled="busy" @click="readMessages(true)">更早消息</button>
            </div>
            <p v-if="!messages.length && !busy">暂无消息。</p>
            <ul class="boss-messages">
              <li v-for="(message, index) in messages" :key="message.id || index">
                <small>{{ message.incoming ? '候选人' : '其他消息' }} {{ timeLabel(message.time) }}</small>
                <p>{{ message.text || (message.attachment ? '附件简历' : message.request ? '附件简历请求' : '非文本消息') }}</p>
                <RouterLink v-if="message.id && batches[message.id]" :to="{ name: 'resume-import-detail', params: { id: batches[message.id] } }">查看导入批次</RouterLink>
                <button v-else-if="message.attachment && message.id" class="btn btn-ghost" type="button" :disabled="busy" @click="importResume(message.id)"><FileDown :size="15" />导入原始附件</button>
                <button v-else-if="externalWrites && message.request && message.id" class="btn btn-ghost" type="button" :disabled="busy" @click="externalAction('accept', message.id)">接受简历</button>
              </li>
            </ul>
            <form v-if="externalWrites" class="boss-toolbar" @submit.prevent="externalAction('reply')">
              <input v-model="reply" maxlength="1000" aria-label="回复内容" placeholder="输入回复" :disabled="busy" />
              <button class="btn btn-ghost" type="submit" :disabled="busy || !reply.trim()"><Send :size="15" />发送</button>
            </form>
          </template>
        </section>
      </div>
    </template>
  </section>
</template>

<style scoped>
.boss-workbench { border-top: 1px solid var(--border-color, #dde2e6); padding: 18px 0; margin: 16px 0; overflow-wrap: anywhere; }
.boss-workbench h2 { font-size: 17px; margin: 0; }
.boss-workbench h3 { font-size: 15px; margin: 0 0 10px; }
.boss-toolbar, .boss-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.boss-toolbar { margin-bottom: 10px; gap: 12px; }
.boss-toolbar input, .boss-toolbar select { min-width: 0; max-width: 100%; }
.boss-filter-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px 12px; margin: 0 0 12px; }
.boss-filter-grid label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
.boss-filter-grid input[type="text"] { width: 100%; min-width: 0; box-sizing: border-box; }
.boss-filter-grid .boss-check { flex-direction: row; align-items: center; gap: 6px; }
.boss-summary { margin: 12px 0; }
.boss-toolbar label { min-width: 0; }
.boss-toolbar label select { max-width: 300px; }
.boss-error { color: var(--danger, #9b2d2d); }
.boss-list, .boss-messages { padding: 0; margin: 0; list-style: none; }
.boss-list li { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.boss-list li, .boss-messages li { border-bottom: 1px solid var(--border-color, #dde2e6); padding: 8px 0; }
.boss-selected { box-shadow: inset 3px 0 #16836d; padding-inline-start: 8px !important; }
.boss-list small, .boss-messages small { display: block; margin-top: 3px; }
.boss-pagination { margin: 8px 0 16px; }
.boss-icon { padding-inline: 7px; }
.boss-search-results.boss-has-detail { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 20px; }
.boss-detail { min-width: 0; border-inline-start: 1px solid var(--border-color, #dde2e6); padding-inline-start: 14px; }
.boss-messages, .boss-resume { max-height: 410px; overflow-y: auto; margin-bottom: 10px; }
.boss-resume, .boss-messages p { white-space: pre-wrap; }
.boss-messages p { margin: 4px 0; }
@media (max-width: 780px) {
  .boss-search-results.boss-has-detail { grid-template-columns: minmax(0, 1fr); }
  .boss-detail { border-inline-start: none; padding-inline-start: 0; }
}
</style>
