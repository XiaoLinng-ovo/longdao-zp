<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { LogIn, LogOut, Pencil, Plus, Power, RefreshCw, RotateCcw, Save, Trash2, X } from '@lucide/vue'
import type { BrowserChannelProvider, ChannelConnectionCapabilities, ChannelConnectionRecord } from '@smartrecruit-pro/contracts'
import PageHeader from '../../../shared/components/PageHeader.vue'
import ChannelLoginDialog from '../components/ChannelLoginDialog.vue'
import { authSession } from '../../auth/session'
import { describeApiFailure } from '../../../shared/utils/errorMessage'
import { getWorkspaceContext } from '../../../shared/api/workspace-context'
import { createPersonalConnection, deleteUnusedPersonalConnection, getConnectionCapabilities, listPersonalConnections, logoutPersonalConnection, recoverPersonalConnection, renamePersonalConnection, setPersonalConnectionEnabled } from '../api'

const capabilities = ref<ChannelConnectionCapabilities | null>(null)
const items = ref<ChannelConnectionRecord[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const notice = ref('')
const dialog = ref<HTMLDialogElement>()
const action = ref<'create' | 'rename' | 'disable' | 'enable' | 'delete' | 'recover' | 'logout' | null>(null)
const target = ref<ChannelConnectionRecord | null>(null)
const label = ref('')
const selectedProvider = ref<BrowserChannelProvider | ''>('')
const availableProviders = computed(() => capabilities.value?.providers ?? [])
const canCreate = computed(() => !!capabilities.value?.managementEnabled && availableProviders.value.length > 0)
const dialogError = ref('')
const loginTarget = ref<ChannelConnectionRecord | null>(null)
function closeLogin(saved = false, verified = false) {
  loginTarget.value = null
  if (saved) notice.value = verified ? 'BOSS 登录已核验，登录状态已保存' : '浏览器资料已保存，平台登录待验证'
  void reload()
}
let generation = 0
const scopeKey = () => JSON.stringify([authSession.sessionId, authSession.user?.id, authSession.user?.workspaceId, getWorkspaceContext().revision])
const title = computed(() => ({ create: '添加渠道连接', rename: '修改连接备注', disable: '停用连接', enable: '重新启用连接', delete: '删除连接', recover: '恢复连接', logout: '退出 BOSS 登录' })[action.value ?? 'create'])
const needsLabel = computed(() => action.value === 'create' || action.value === 'rename')
const canSubmit = computed(() => !saving.value && (!needsLabel.value || (label.value.trim().length > 0 && label.value.trim().length <= 80))
  && (action.value !== 'create' || (selectedProvider.value !== '' && availableProviders.value.includes(selectedProvider.value))))
const statuses: Record<ChannelConnectionRecord['status'], string> = {
  login_required: '待登录', session_saved: '资料已保存，登录待验证', ready_idle: '已登录', running: '连接占用中', needs_verification: '需在平台登录或验证', disabled: '已停用',
}
const providers = { boss: 'BOSS 直聘', liepin: '猎聘', '51job': '前程无忧' }
function statusLabel(item: ChannelConnectionRecord) {
  if (item.loginRecoveryRequired) return '旧会话待恢复'
  if (capabilities.value?.bossCliLogin && item.provider === 'boss' && !item.bossCliBound
    && item.status !== 'running' && item.status !== 'disabled') return '待绑定 BOSS'
  return statuses[item.status]
}

function closeDialog() {
  if (saving.value) return
  dialog.value?.close()
  action.value = null
  target.value = null
  dialogError.value = ''
}
async function openDialog(kind: NonNullable<typeof action.value>, item?: ChannelConnectionRecord) {
  if (loading.value || saving.value || !capabilities.value?.managementEnabled) return
  if (kind === 'create' && !canCreate.value) return
  action.value = kind
  target.value = item ? { ...item } : null
  label.value = item?.label ?? ''
  selectedProvider.value = availableProviders.value[0] ?? ''
  dialogError.value = ''
  await nextTick()
  dialog.value?.showModal()
}
async function reload(more = false) {
  const version = ++generation
  const scope = scopeKey()
  loading.value = true
  error.value = ''
  if (!more) capabilities.value = null
  try {
    const available = more ? capabilities.value! : await getConnectionCapabilities()
    if (version !== generation || scope !== scopeKey()) return
    capabilities.value = available
    if (!available.managementEnabled) { items.value = []; nextCursor.value = null; return }
    const page = await listPersonalConnections(more ? nextCursor.value ?? undefined : undefined)
    if (version !== generation || scope !== scopeKey()) return
    items.value = more ? [...items.value, ...page.items.filter(item => !items.value.some(current => current.id === item.id))] : page.items
    nextCursor.value = page.nextCursor
  } catch (cause) {
    if (version === generation && scope === scopeKey()) {
      const failure = describeApiFailure(cause, '渠道连接加载失败')
      error.value = !capabilities.value && failure.status === 404
        ? '当前后端尚未部署招聘渠道服务，请联系管理员更新后端。'
        : failure.message
    }
  } finally {
    if (version === generation) loading.value = false
  }
}
let refreshingOccupied = false
async function refreshOccupiedConnections() {
  if (refreshingOccupied || loading.value || saving.value || action.value || loginTarget.value || !capabilities.value?.managementEnabled
      || !items.value.some(item => item.status === 'running')) return
  const version = generation
  const scope = scopeKey()
  const loadedCount = items.value.length
  refreshingOccupied = true
  try {
    const refreshed: ChannelConnectionRecord[] = []
    const seen = new Set<string>()
    let cursor: string | null = null
    do {
      const page = await listPersonalConnections(cursor ?? undefined)
      if (version !== generation || scope !== scopeKey() || loading.value || saving.value || action.value || loginTarget.value) return
      refreshed.push(...page.items)
      cursor = page.nextCursor
      if (cursor && seen.has(cursor)) return
      if (cursor) seen.add(cursor)
    } while (cursor && refreshed.length < loadedCount)
    items.value = refreshed
    nextCursor.value = cursor
  } catch { /* Keep the last known server state; a failed refresh must not unlock a connection. */ }
  finally { refreshingOccupied = false }
}
async function submit() {
  if (!canSubmit.value || !action.value || !capabilities.value?.managementEnabled) return
  const version = generation
  const scope = scopeKey()
  const kind = action.value
  const current = target.value
  saving.value = true
  dialogError.value = ''
  notice.value = ''
  try {
    if (kind === 'create' && selectedProvider.value) await createPersonalConnection(label.value.trim(), selectedProvider.value)
    else if (current && kind === 'rename') await renamePersonalConnection(current.id, current.revision, label.value.trim())
    else if (current && kind === 'delete') await deleteUnusedPersonalConnection(current.id, current.revision)
    else if (current && kind === 'recover') await recoverPersonalConnection(current.id, current.revision)
    else if (current && kind === 'logout') await logoutPersonalConnection(current.id, current.revision)
    else if (current) await setPersonalConnectionEnabled(current.id, current.revision, kind === 'enable')
    else throw new Error('Connection is missing')
    if (version !== generation || scope !== scopeKey()) return
    saving.value = false
    closeDialog()
    notice.value = kind === 'create' ? '连接已创建，等待登录验证' : kind === 'rename' ? '备注已更新' : kind === 'delete' ? '连接已删除' : kind === 'disable' ? '连接已停用' : kind === 'recover' ? '旧会话占用已释放，请重新登录 BOSS' : kind === 'logout' ? '已退出 BOSS 登录，账号绑定已解除' : '连接已启用，需重新登录验证'
    await reload()
  } catch (cause) {
    if (version === generation && scope === scopeKey()) dialogError.value = describeApiFailure(cause, '连接操作失败，请刷新后重试').message
  } finally {
    if (scope === scopeKey()) saving.value = false
  }
}

watch(() => [authSession.sessionId, authSession.user?.id, authSession.user?.workspaceId], () => {
  generation += 1
  saving.value = false
  closeDialog()
  items.value = []
  capabilities.value = null
  nextCursor.value = null
  notice.value = ''
  loginTarget.value = null
  void reload()
}, { immediate: true })
const occupiedPoll = setInterval(() => { void refreshOccupiedConnections() }, 5000)
onBeforeUnmount(() => { generation += 1; clearInterval(occupiedPoll) })
</script>

<template>
  <main class="channel-connections">
    <PageHeader title="招聘渠道">
      <div class="channel-toolbar">
        <button class="btn btn-ghost icon-button" type="button" title="刷新连接" aria-label="刷新连接" :disabled="loading || saving" @click="reload()"><RefreshCw :size="16" /></button>
        <button class="btn btn-primary" type="button" :disabled="!canCreate || loading || saving" @click="openDialog('create')"><Plus :size="16" />添加连接</button>
      </div>
    </PageHeader>
    <p v-if="error" class="error-note" role="alert">{{ error }}</p>
    <p v-if="notice" class="success-note" role="status">{{ notice }}</p>
    <p v-if="capabilities && !capabilities.managementEnabled" class="channel-availability" role="status">招聘渠道连接管理尚未启用</p>
    <section v-if="capabilities?.managementEnabled" aria-label="我的渠道连接" :aria-busy="loading">
      <p v-if="!availableProviders.length" class="channel-availability" role="status">管理员尚未启用招聘渠道</p>
      <div class="channel-section-head"><h3>我的连接</h3><span>已加载 {{ items.length }} 个</span></div>
      <p v-if="!capabilities.loginEnabled" class="channel-availability" role="status">{{ capabilities.bossCliLogin ? '当前入口不支持桌面登录，请使用 Windows 或 Mac 的本机端。' : '平台登录暂未开放 · 岗位发布与消息任务未启用' }}</p>
      <p v-if="items.some(item => item.loginRecoveryRequired)" class="channel-availability" role="status">旧会话未确认关闭。可点击“恢复连接”释放失效占用；确认当前没有 BOSS 窗口运行后再操作，释放后需重新登录。</p>
      <p v-if="items.some(item => item.status === 'running' && !item.loginRecoveryRequired)" class="channel-availability" role="status">连接正在被登录窗口或其他任务占用，并不代表正在发布岗位。系统会自动刷新，释放后恢复操作。</p>
      <div class="channel-table-scroll">
        <table>
          <thead><tr><th scope="col">连接备注</th><th scope="col">招聘平台</th><th scope="col">登录状态</th><th scope="col">自动化</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="item in items" :key="item.id">
              <td class="channel-label">{{ item.label }}</td><td>{{ providers[item.provider] }}</td>
              <td><span class="channel-status" :class="`state-${item.status}`">{{ statusLabel(item) }}</span></td>
              <td>{{ item.automationEnabled ? '已启用' : '未启用' }}</td>
              <td><div class="channel-row-actions">
                <button v-if="capabilities.loginEnabled && item.provider === 'boss' && availableProviders.includes(item.provider)" class="btn btn-ghost icon-button" type="button" :title="`登录 ${item.label}`" :aria-label="`登录 ${item.label}`" :disabled="loading || saving || item.status === 'running' || item.status === 'disabled'" @click="loginTarget = { ...item }"><LogIn :size="15" /></button>
                <button v-if="item.loginRecoveryRequired && capabilities.loginEnabled" class="btn btn-ghost icon-button" type="button" :title="`恢复 ${item.label}`" :aria-label="`恢复 ${item.label}`" :disabled="loading || saving" @click="openDialog('recover', item)"><RotateCcw :size="15" /></button>
                <button v-if="item.bossCliBound && capabilities.bossCliLogin && capabilities.loginEnabled" class="btn btn-ghost icon-button" type="button" :title="`退出 BOSS 登录 ${item.label}`" :aria-label="`退出 BOSS 登录 ${item.label}`" :disabled="loading || saving || item.status === 'running' || item.status === 'disabled'" @click="openDialog('logout', item)"><LogOut :size="15" /></button>
                <button class="btn btn-ghost icon-button" type="button" :title="`修改 ${item.label} 的备注`" :aria-label="`修改 ${item.label} 的备注`" :disabled="loading || saving || item.status === 'running'" @click="openDialog('rename', item)"><Pencil :size="15" /></button>
                <button class="btn btn-ghost icon-button" type="button" :title="`${item.status === 'disabled' ? '启用' : '停用'} ${item.label}`" :aria-label="`${item.status === 'disabled' ? '启用' : '停用'} ${item.label}`" :disabled="loading || saving || item.status === 'running' || (item.status === 'disabled' && !availableProviders.includes(item.provider))" @click="openDialog(item.status === 'disabled' ? 'enable' : 'disable', item)"><Power :size="15" /></button>
                <button v-if="item.canDelete" class="btn btn-ghost icon-button" type="button" :title="`删除 ${item.label}`" :aria-label="`删除 ${item.label}`" :disabled="loading || saving" @click="openDialog('delete', item)"><Trash2 :size="15" /></button>
              </div></td>
            </tr>
            <tr v-if="!items.length"><td colspan="5" class="channel-empty">{{ loading ? '正在加载...' : error ? '连接暂不可用' : '暂无渠道连接' }}</td></tr>
          </tbody>
        </table>
      </div>
      <footer v-if="nextCursor" class="channel-footer"><button class="btn btn-ghost" type="button" :disabled="loading || saving" @click="reload(true)">{{ loading ? '正在加载...' : '加载更多' }}</button></footer>
    </section>
    <p v-else-if="loading" class="channel-empty" role="status">正在加载...</p>
    <ChannelLoginDialog v-if="loginTarget" :connection="loginTarget" @closed="closeLogin" />
    <dialog ref="dialog" class="channel-dialog" aria-labelledby="channel-dialog-title" @cancel="saving ? $event.preventDefault() : closeDialog()">
      <form @submit.prevent="submit">
        <header><h3 id="channel-dialog-title">{{ title }}</h3><button class="btn btn-ghost icon-button" type="button" title="关闭" aria-label="关闭" :disabled="saving" @click="closeDialog"><X :size="16" /></button></header>
        <template v-if="needsLabel">
          <template v-if="action === 'create'">
            <label for="channel-connection-provider">招聘渠道</label>
            <select id="channel-connection-provider" v-model="selectedProvider" required :disabled="saving">
              <option v-for="provider in availableProviders" :key="provider" :value="provider">{{ providers[provider] }}</option>
            </select>
          </template>
          <label for="channel-connection-label">连接备注</label>
          <input id="channel-connection-label" v-model="label" maxlength="80" required autocomplete="off" :disabled="saving" autofocus />
        </template>
        <p v-else-if="action === 'disable'">确认停用“{{ target?.label }}”？连接将不再进入后续任务。此操作不会退出平台账号。</p>
        <p v-else-if="action === 'delete'">确认删除未使用的连接“{{ target?.label }}”？此操作无法撤销。</p>
        <p v-else-if="action === 'recover'">确认释放“{{ target?.label }}”的旧会话占用？仅在确认没有对应 BOSS 窗口仍在运行时操作；释放后需要重新登录，系统不会自动调用任何 BOSS 业务命令。</p>
        <p v-else-if="action === 'logout'">确认退出“{{ target?.label }}”的 BOSS 登录？只清理当前平台用户专属目录中的 BOSS 登录态并解除账号绑定，不会影响其他平台用户；之后需要重新登录 BOSS。</p>
        <p v-else>确认重新启用“{{ target?.label }}”？需重新验证登录状态，自动化仍保持关闭。</p>
        <p v-if="dialogError" class="error-note" role="alert">{{ dialogError }}</p>
        <footer><button class="btn btn-ghost" type="button" :disabled="saving" @click="closeDialog">取消</button><button class="btn btn-primary" type="submit" :disabled="!canSubmit"><Save v-if="needsLabel" :size="15" /><Trash2 v-else-if="action === 'delete'" :size="15" /><RotateCcw v-else-if="action === 'recover'" :size="15" /><LogOut v-else-if="action === 'logout'" :size="15" /><Power v-else :size="15" />{{ saving ? '提交中...' : needsLabel ? '保存' : action === 'delete' ? '确认删除' : action === 'recover' ? '确认恢复' : action === 'logout' ? '确认退出' : '确认' }}</button></footer>
      </form>
    </dialog>
  </main>
</template>

<style scoped>
.channel-connections { min-width: 0; }
.channel-toolbar, .channel-row-actions { display: flex; gap: 8px; align-items: center; }
.channel-connections .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; border-radius: 6px; min-height: 36px; }
.channel-connections .btn:disabled { opacity: .5; cursor: not-allowed; transform: none; }
.channel-connections .icon-button { width: 36px; height: 36px; padding: 0; flex-shrink: 0; }
.channel-section-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 16px 0; }
.channel-section-head h3 { margin: 0; font-size: 15px; }
.channel-section-head span, .channel-availability { font-size: 13px; color: #596579; }
.channel-availability { padding: 12px 0; border-bottom: 1px solid #e2e7ee; line-height: 1.7; margin: 0 0 12px; }
.channel-table-scroll { overflow-x: auto; max-width: 100%; }
table { width: 100%; border-collapse: collapse; text-align: left; font-size: 13px; }
th, td { border-bottom: 1px solid #e2e7ee; padding: 12px; line-height: 1.6; }
th { background: #f5f7fa; color: #596579; font-size: 12px; }
.channel-label { min-width: 120px; max-width: 320px; overflow-wrap: anywhere; }
.channel-status { white-space: nowrap; color: #946500; }
.state-ready_idle { color: #16734f; }.state-running { color: #2563ba; }.state-disabled { color: #697386; }
.channel-empty { text-align: center; padding: 40px 12px; color: #596579; }
.channel-footer { display: flex; justify-content: center; padding: 16px; }
.channel-dialog { box-sizing: border-box; width: min(440px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow: auto; border: 1px solid #dde4ec; border-radius: 8px; padding: 20px; color: #253143; }
.channel-dialog::backdrop { background: rgb(20 30 42 / .4); }
.channel-dialog header { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 20px; }
.channel-dialog h3 { font-size: 17px; margin: 0; }
.channel-dialog p { font-size: 13px; line-height: 1.8; overflow-wrap: anywhere; }
.channel-dialog label { display: block; font-size: 13px; margin: 12px 0 8px; }
.channel-dialog input, .channel-dialog select { box-sizing: border-box; min-width: 0; width: 100%; border: 1px solid #b8c4d2; border-radius: 6px; padding: 10px; font: inherit; }
.channel-dialog footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 24px; }
@media (max-width: 600px) { th, td { padding: 10px 8px; } table { min-width: 520px; } }
</style>
