<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowRightToLine, CornerDownLeft, Delete, Eye, LoaderCircle, RefreshCw, Send, X } from '@lucide/vue'
import type { ChannelConnectionRecord, ChannelLoginAction, ChannelLoginView, ChannelPublicationExecution } from '@smartrecruit-pro/contracts'
import { authSession } from '../../auth/session'
import { getWorkspaceContext } from '../../../shared/api/workspace-context'
import { describeApiFailure } from '../../../shared/utils/errorMessage'
import { actPersonalLogin, readPersonalLogin, startPersonalLogin, stopPersonalLogin } from '../api'
import { actPublicationExecution, getPublicationExecution } from '../publication-api'
import ChannelPublicationStatusDialog from './ChannelPublicationStatusDialog.vue'
import ChannelSmsLogin from './ChannelSmsLogin.vue'
import ChannelGuidedLogin from './ChannelGuidedLogin.vue'

const props = defineProps<{ connection: ChannelConnectionRecord; inspectionLogin?: ChannelLoginView; publication?: { jobId: string; execution: ChannelPublicationExecution; login: ChannelLoginView | null; autoPrepare?: boolean } }>()
const emit = defineEmits<{ closed: [saved?: boolean, verified?: boolean] }>()
const dialog = ref<HTMLDialogElement>()
const view = ref<ChannelLoginView | null>(null)
const resultFrame = ref<ChannelLoginView['frame']>(null)
const busy = ref(true)
const pendingLoginAction = ref<string>()
const verifyingLogin = ref(false)
let verifyUntil = 0
let restoredSessionChecked = false
let authenticatedSessionChecked = false
const guidedLogin = computed(() => !props.publication && !props.inspectionLogin && view.value?.guidedLoginProtocol === 1)
const cliAuthorization = computed(() => !props.publication && !props.inspectionLogin && view.value?.cliLogin === true)
const loginMode = ref<'qr' | 'sms' | null>(null)
const requestedMode = ref<'qr' | 'sms' | null>(null)
let frameUntil = 0
const showLoginScreen = computed(() => !guidedLogin.value || loginMode.value === 'qr' || view.value?.loginFeedback?.stage === 'authenticated' || !!error.value || view.value?.loginFeedback?.state === 'needs_attention' || view.value?.smsFeedback?.state === 'needs_attention')
const preparing = ref(!!props.publication?.autoPrepare)
const manualPlatform = ref(false)
const savingLogin = ref(false)
const error = ref('')
const text = ref('')
const keyboard = ref<HTMLTextAreaElement>()
const inputPosition = ref({ left: '0px', top: '0px' })
const zoom = ref(100)
const now = ref(Date.now())
const sessionLost = ref(false)
const sessionUnavailable = computed(() => sessionLost.value || !!view.value && (now.value >= Date.parse(view.value.expiresAt)
  || ['closed', 'saved', 'recovery_required'].includes(view.value.state)))
const lostSessionMessage = '平台会话已失效或无法继续使用，请关闭旧任务后重新打开平台；不会自动重新发布。'
const execution = ref(props.publication?.execution)
const statusOpen = ref(false)
const outcomeStates = ['submitting', 'submitted', 'pending_review', 'published', 'unknown']
const submissionAttempted = ref(outcomeStates.includes(execution.value?.state ?? ''))
const submitting = computed(() => busy.value && !preparing.value && execution.value?.state === 'awaiting_confirmation' && submissionAttempted.value)
const outcomeState = computed(() => submitting.value ? 'submitting' : outcomeStates.includes(execution.value?.state ?? '') ? execution.value!.state : null)
const outcomeDescriptions: Record<string, string> = {
  submitting: '正在处理发布确认，尚未收到平台结果，请勿关闭窗口或重复发布。',
  submitted: 'BOSS 已接收提交。职位是否对外展示，请以平台职位管理中的状态为准。',
  pending_review: '平台已提示职位审核中，尚不能视为已对外发布。',
  published: '平台已确认职位发布。',
  unknown: '未取得可确认的发布回执，暂时无法判断是否发布成功。这不代表发布失败，请先到 BOSS 职位管理核对，勿重复发布。',
}
const loginRequired = computed(() => execution.value?.state === 'needs_attention' && /请(?:先|完成).*?(?:登录|验证)/.test(execution.value.reason))
const publicationModal = computed(() => !props.publication || (!preparing.value && (manualPlatform.value || loginRequired.value
  || !!execution.value && !['opening', 'waiting_login', 'needs_attention'].includes(execution.value.state))))
const closeFailed = ref(false)
const closeRequested = ref(false)
const confirmUntil = computed(() => execution.value?.confirmationExpiresAt ? Date.parse(execution.value.confirmationExpiresAt) : 0)
const canConfirm = computed(() => !sessionUnavailable.value && execution.value?.state === 'awaiting_confirmation' && !!execution.value.confirmationDigest && now.value < confirmUntil.value)
const executionLabels = { opening: '正在打开平台', waiting_login: '等待平台登录或继续填表', needs_attention: '平台需要处理',
  awaiting_confirmation: '请核对平台实际内容后确认发布', submitting: '正在确认发布',
  submitted: 'BOSS 已接收提交', pending_review: '平台审核中', published: '平台已发布', unknown: '无法确认是否发布成功',
  failed: '未提交', cancelled: '已取消' }
let clock: ReturnType<typeof setInterval> | undefined
let alive = true, timer: ReturnType<typeof setTimeout> | undefined
let inspectionPoll: ReturnType<typeof setInterval> | undefined
let inputTimer: ReturnType<typeof setTimeout> | undefined
let composing = false
let closing = false
let frameReceivedAt = 0
const actions: Array<{ action: ChannelLoginAction; sequence?: number }> = []
let gesture: { pointerId: number; image: HTMLImageElement; x: number; y: number } | null = null
let pointerHeld = false
const currentScope = () => JSON.stringify([authSession.sessionId, authSession.user?.id, authSession.user?.workspaceId, getWorkspaceContext().revision])
const originalScope = currentScope()
const usable = () => alive && !closing && originalScope === currentScope()
const waiting = computed(() => !sessionUnavailable.value && view.value?.state === 'waiting_login' && (!execution.value || ['waiting_login', 'needs_attention'].includes(execution.value.state)))
const canVerifyLogin = computed(() => (waiting.value && !!view.value?.frame) || view.value?.state === 'verification_pending')
const active = computed(() => !sessionUnavailable.value && (waiting.value || ['page_unavailable', 'save_failed', 'verification_pending'].includes(view.value?.state ?? '')))
const remaining = computed(() => view.value ? Math.max(0, Math.ceil((Date.parse(view.value.expiresAt) - now.value) / 1000)) : 0)
const remainingTime = computed(() => `${Math.floor(remaining.value / 60)}:${String(remaining.value % 60).padStart(2, '0')}`)
const status = computed(() => sessionUnavailable.value ? lostSessionMessage : view.value ? ({ waiting_login: '等待扫码或登录', verification_pending: '登录窗口已保留，请查看平台页面',
  save_failed: '登录态保存失败，资料已暂存，正在重试；关闭将取消本次保存',
  page_unavailable: view.value.pageIssue === 'returned_to_blank'
    ? '平台登录页已返回空白，尚未登录成功，请刷新画面' : '平台画面暂未取得，请刷新重试；浏览器状态尚未确认',
  saved: '登录资料已保存',
  closed: '登录会话已关闭', recovery_required: '运行器状态异常，需管理员检查' })[view.value.state] : '正在打开平台登录页...')

function accept(result: ChannelLoginView) {
  view.value = result
  sessionLost.value = false
  if (result.frame) frameReceivedAt = Date.now()
  if (result.state === 'saved') {
    requestedMode.value = null
    verifyingLogin.value = false
    savingLogin.value = false
    if (result.loginVerified || result.cliLogin) emit('closed', true, true)
    else emit('closed', true)
  }
}

function schedule() {
  clearTimeout(timer)
  if (usable() && cliAuthorization.value && !busy.value && !closeRequested.value && active.value) {
    if (view.value?.loginSession === 'scanning' || view.value?.loginSession === 'saving' || view.value?.state === 'verification_pending') {
      timer = setTimeout(() => { void refresh(false) }, 1500)
      return
    }
  }
  if (usable() && guidedLogin.value && waiting.value && view.value?.frame && !busy.value && !verifyingLogin.value && !actions.length && !closeRequested.value && !requestedMode.value) {
    const authenticated = view.value.loginFeedback?.state === 'ready' && view.value.loginFeedback.stage === 'authenticated'
    const restored = !restoredSessionChecked && ['session_saved', 'ready_idle', 'needs_verification'].includes(props.connection.status)
    if (restored || authenticated && !authenticatedSessionChecked) {
      restoredSessionChecked ||= restored
      authenticatedSessionChecked ||= authenticated
      verifyLogin()
      return
    }
  }
  if (usable() && view.value?.state === 'save_failed' && !gesture && !actions.length && !composing) {
    timer = setTimeout(() => { void refresh() }, 2500)
    return
  }
  if (usable() && guidedLogin.value && verifyingLogin.value && !busy.value && !actions.length) {
    if (Date.now() >= verifyUntil) {
      verifyingLogin.value = false
      error.value = '尚未确认登录成功，未保存登录状态。请查看 BOSS 提示，完成验证后继续核验登录。'
    } else if (canVerifyLogin.value) timer = setTimeout(() => { act({ kind: 'verify_login' }) }, 1500)
    else timer = setTimeout(() => { void refresh(false) }, 1500)
    return
  }
  if (usable() && guidedLogin.value && active.value && !sessionUnavailable.value && !busy.value && !gesture && !pointerHeld && !actions.length && !composing) {
    if (requestedMode.value && waiting.value && view.value?.frame) {
      const mode = requestedMode.value
      requestedMode.value = null
      act({ kind: 'login_mode', mode })
    } else if ((requestedMode.value || !view.value?.frame) && view.value?.state !== 'save_failed') {
      if (Date.now() < frameUntil) timer = setTimeout(() => { void refresh(false) }, 1500)
      else if (requestedMode.value) {
        requestedMode.value = null
        error.value = '平台画面加载超时，请重新选择登录方式或刷新画面。'
      }
    }
  }
}
function selectLoginMode(mode: 'qr' | 'sms') {
  if (!usable() || !guidedLogin.value || !active.value || busy.value || verifyingLogin.value) return
  loginMode.value = mode
  requestedMode.value = mode
  frameUntil = Date.now() + 45000
  error.value = ''
  if (view.value) view.value = { ...view.value, loginFeedback: undefined, smsFeedback: undefined }
  schedule()
}
function verifyLogin() {
  if (!usable() || !guidedLogin.value || busy.value || verifyingLogin.value) return
  if (view.value?.cliLogin === true) {
    if (view.value.loginSession !== 'scanning') return
    savingLogin.value = true
    act({ kind: 'save_session' })
    return
  }
  if (!canVerifyLogin.value || requestedMode.value) { void refresh(); return }
  verifyingLogin.value = true; verifyUntil = Date.now() + 30000
  act({ kind: 'verify_login' })
}
async function cleanup(result: ChannelLoginView | null) {
  if (props.publication && execution.value) {
    if (originalScope === currentScope() && !closing) await actPublicationExecution(props.publication.jobId, execution.value, 'close').catch(() => undefined)
    return
  }
  if (result && ['waiting_login', 'page_unavailable', 'save_failed', 'verification_pending'].includes(result.state) && originalScope === currentScope()) {
    await stopPersonalLogin(props.connection.id, result.sessionId).catch(() => undefined)
  }
}
async function refresh(clearError = true) {
  if (!usable() || busy.value || gesture || sessionUnavailable.value) return
  const sessionId = view.value?.sessionId ?? execution.value?.sessionId
  if (!sessionId) { sessionLost.value = true; error.value = lostSessionMessage; return }
  busy.value = true
  try {
    const result = await readPersonalLogin(props.connection.id, sessionId)
    if (usable()) { accept(result); if (outcomeState.value) resultFrame.value = result.frame; if (clearError) error.value = ''; return true }
    else await cleanup(result)
  } catch (cause) {
    if (usable()) {
      const failure = describeApiFailure(cause, '登录画面刷新失败')
      sessionLost.value = ['CHANNEL_LOGIN_NOT_FOUND', 'DESKTOP_SESSION_INACTIVE', 'DESKTOP_BROWSER_CLOSED', 'CHANNEL_DESKTOP_TIMEOUT', 'CHANNEL_DESKTOP_UNAVAILABLE'].includes(failure.code ?? '')
      if (view.value) view.value = { ...view.value, frame: null }
      resultFrame.value = null
      error.value = sessionLost.value ? lostSessionMessage : failure.message
    }
  }
  finally { busy.value = false; void drain(); schedule() }
}
function discardInput() {
  clearTimeout(inputTimer); actions.length = 0; text.value = ''
  savingLogin.value = false
  if (keyboard.value) keyboard.value.value = ''
}
async function drain() {
  if (!usable()) { discardInput(); return }
  if (busy.value || composing || !actions.length) return
  const next = actions.shift()!
  const action = next.action
  const sequence = next.sequence ?? view.value?.sequence
  if (!active.value || !view.value || sequence === undefined
    || (!waiting.value && !(view.value.state === 'page_unavailable' && action.kind === 'refresh')
      && !(view.value.state === 'verification_pending' && (action.kind === 'verify_login' || action.kind === 'save_session'
        || (action.kind === 'refresh' && view.value.cliLogin === true))))) return
  clearTimeout(timer); busy.value = true; error.value = ''
  pendingLoginAction.value = action.kind
  let failed = false
  try {
    const result = await actPersonalLogin(props.connection.id, view.value.sessionId, sequence, action)
    if (usable()) {
      accept(result)
      if (result.cliLogin === true && result.loginSession === 'saving' && action.kind === 'save_session') {
        try { accept(await stopPersonalLogin(props.connection.id, result.sessionId)) }
        catch (cause) { error.value = describeApiFailure(cause, '确认登录核验结果失败，尚未再次扫码').message }
      }
      if (guidedLogin.value && action.kind === 'sms_login' && result.smsFeedback?.state === 'login_clicked') {
        verifyingLogin.value = true; verifyUntil = Date.now() + 30000
      }
      if (action.kind === 'verify_login' && result.loginFeedback?.state === 'needs_attention') verifyingLogin.value = false
      if (action.kind === 'verify_login' && !['waiting_login', 'verification_pending', 'save_failed', 'saved'].includes(result.state)) {
        verifyingLogin.value = false
        error.value = '平台页面暂不可用，尚未确认登录成功。请刷新画面后继续核验。'
      }
    }
    else await cleanup(result)
    if (action.kind === 'pointer') pointerHeld = action.phase === 'down' || action.phase === 'move'
  } catch (cause) {
    failed = true; discardInput(); gesture = null
    verifyingLogin.value = false
    if (usable()) error.value = describeApiFailure(cause, '登录操作失败，请刷新画面后重试').message
  }
  finally {
    busy.value = false
    pendingLoginAction.value = undefined
    if (action.kind === 'save_session') savingLogin.value = false
    if (!usable()) { discardInput(); await cleanup(view.value) }
    else if (failed) {
      await refresh(false)
      if (pointerHeld && usable() && waiting.value) {
        pointerHeld = false
        act({ kind: 'pointer', phase: 'cancel', x: 0, y: 0 })
      }
    }
    else { void drain(); schedule() }
  }
}
function act(action: ChannelLoginAction, sequence?: number, buffered = false) {
  if (!usable() || !active.value) return
  if (guidedLogin.value && verifyingLogin.value && action.kind !== 'verify_login') return
  if (guidedLogin.value && !view.value?.cliLogin && !['refresh', 'verify_login'].includes(action.kind) && !view.value?.frame) return
  if (action.kind === 'login_mode') loginMode.value = action.mode
  clearTimeout(timer); clearTimeout(inputTimer)
  const last = actions.at(-1)
  if (action.kind === 'pointer' && action.phase === 'move' && last?.action.kind === 'pointer' && last.action.phase === 'move') {
    last.action = action
  } else if (action.kind === 'text' && last?.action.kind === 'text' && last.action.text.length + action.text.length <= 256) {
    last.action.text += action.text
  } else if (actions.length < 64) actions.push({ action, sequence })
  else {
    discardInput(); error.value = '输入过快，请等待画面更新后重试'; return
  }
  if (buffered) inputTimer = setTimeout(() => { void drain() }, 80)
  else void drain()
}
function typeText(value: string, buffered = false) {
  if (!value || gesture || pointerHeld) return
  if (!freshInput()) return
  if (value.length > 256 || /[^\x20-\x7e]/.test(value)) {
    error.value = '平台登录输入仅支持英文字母、数字和英文符号，单次最多 256 个字符'
    return
  }
  act({ kind: 'text', text: value }, undefined, buffered)
}
function keyboardInput(event: Event) {
  if (composing || (event as InputEvent).isComposing) return
  const target = event.target as HTMLTextAreaElement
  const value = target.value; target.value = ''
  typeText(value, true)
}
function compositionEnd(event: CompositionEvent) {
  composing = false; keyboardInput(event); schedule()
}
function compositionStart() { composing = true; clearTimeout(timer) }
function keydown(event: KeyboardEvent) {
  if (gesture || pointerHeld) { event.preventDefault(); return }
  if (composing || event.isComposing || event.keyCode === 229) return
  if (event.ctrlKey || event.metaKey || event.altKey) return
  if (['Tab', 'Enter', 'Backspace', 'Escape'].includes(event.key)) {
    event.preventDefault(); event.stopPropagation()
    if (!freshInput()) return
    act({ kind: 'key', key: event.key as 'Tab' | 'Enter' | 'Backspace' | 'Escape' })
  }
}
function paste(event: ClipboardEvent) {
  event.preventDefault()
  typeText(event.clipboardData?.getData('text/plain') ?? '')
}
function enterText() {
  const value = text.value
  text.value = ''
  typeText(value)
}
function saveLogin() {
  if (!usable() || !waiting.value || savingLogin.value) return
  if (view.value?.cliLogin === true && view.value.loginSession !== 'scanning') return
  savingLogin.value = true
  void act({ kind: 'save_session' })
}
function freshInput() {
  if (guidedLogin.value && verifyingLogin.value) return false
  if (busy.value || Date.now() - frameReceivedAt < 4000) return true
  error.value = '画面较旧，正在更新；请根据新画面再次操作'
  void refresh(false)
  return false
}
async function reloadPage() {
  if (guidedLogin.value) frameUntil = Date.now() + 45000
  if (!await refresh()) return
  if (!guidedLogin.value && usable() && !busy.value && view.value?.state === 'page_unavailable' && !actions.length) act({ kind: 'refresh' })
}
function point(event: PointerEvent) {
  const image = event.currentTarget as HTMLImageElement
  const bounds = image.getBoundingClientRect()
  return { x: Math.max(0, Math.min(1279, (event.clientX - bounds.left) * 1280 / bounds.width)),
    y: Math.max(0, Math.min(799, (event.clientY - bounds.top) * 800 / bounds.height)) }
}
function pointerDown(event: PointerEvent) {
  if (busy.value || verifyingLogin.value || gesture || pointerHeld || actions.length || !waiting.value || !view.value || event.button !== 0 || !event.isPrimary) return
  if (!freshInput()) return
  clearTimeout(timer)
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect()
  inputPosition.value = { left: `${event.clientX - bounds.left}px`, top: `${event.clientY - bounds.top}px` }
  keyboard.value?.focus({ preventScroll: true })
  const p = point(event)
  gesture = { pointerId: event.pointerId, image: event.currentTarget as HTMLImageElement, ...p }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  pointerHeld = true
  act({ kind: 'pointer', phase: 'down', ...p }, view.value.sequence)
}
function pointerMove(event: PointerEvent) {
  if (!gesture || event.pointerId !== gesture.pointerId) return
  const p = point(event)
  if (Math.hypot(p.x - gesture.x, p.y - gesture.y) < 2) return
  gesture.x = p.x; gesture.y = p.y
  act({ kind: 'pointer', phase: 'move', ...p })
}
function pointerUp(event: PointerEvent) {
  if (!gesture || event.pointerId !== gesture.pointerId) return
  const current = gesture
  gesture = null
  if (current.image.hasPointerCapture?.(event.pointerId)) current.image.releasePointerCapture(event.pointerId)
  act({ kind: 'pointer', phase: 'up', ...point(event) })
}
function cancelGesture() {
  if (!gesture) return
  gesture = null
  act({ kind: 'pointer', phase: 'cancel', x: 0, y: 0 })
}
function visibilityChanged() { if (document.hidden) cancelGesture() }
async function close() {
  discardInput(); keyboard.value?.blur()
  if (closing) return
  if (busy.value) { closeRequested.value = true; return }
  closeRequested.value = false
  closing = true
  if (props.publication && execution.value) {
    busy.value = true
    try { execution.value = await actPublicationExecution(props.publication.jobId, execution.value, 'close') }
    catch (cause) {
      error.value = describeApiFailure(cause, '关闭发布窗口失败，请刷新任务状态后重试').message
      closeFailed.value = true
      busy.value = false; closing = false; return
    }
    busy.value = false; emit('closed'); return
  }
  if (!busy.value && active.value && view.value) {
    clearTimeout(timer); busy.value = true
    try { view.value = await stopPersonalLogin(props.connection.id, view.value.sessionId) }
    catch (cause) {
      if (alive && originalScope === currentScope()) error.value = describeApiFailure(cause, '关闭登录窗口失败，请重试').message
      busy.value = false; closing = false; schedule(); return
    }
    busy.value = false
  }
  emit('closed')
}
async function publicationAction(action: 'prepare' | 'confirm') {
  if (!props.publication || !execution.value || busy.value || !usable() || sessionUnavailable.value) return
  if (action === 'confirm') {
    submissionAttempted.value = true
    resultFrame.value = null
    if (view.value) view.value = { ...view.value, frame: null }
  } else submissionAttempted.value = false
  discardInput(); busy.value = true; error.value = ''; preparing.value = action === 'prepare'; manualPlatform.value = false
  try {
    const result = await actPublicationExecution(props.publication.jobId, execution.value, action)
    if (!usable()) {
      if (originalScope === currentScope()) await actPublicationExecution(props.publication.jobId, result, 'close').catch(() => undefined)
      return
    }
    execution.value = result
    if (result.sessionId && (result.snapshot || result.state === 'needs_attention' || result.state === 'unknown') && result.state !== 'submitting') {
      try {
        const picture = await readPersonalLogin(props.connection.id, result.sessionId)
        if (usable()) { accept(picture); if (outcomeState.value) resultFrame.value = picture.frame }
      } catch (cause) {
        if (usable()) {
          const failure = describeApiFailure(cause, '发布任务状态已保存，但平台画面读取失败，请刷新画面')
          sessionLost.value = ['CHANNEL_LOGIN_NOT_FOUND', 'DESKTOP_SESSION_INACTIVE', 'DESKTOP_BROWSER_CLOSED', 'CHANNEL_DESKTOP_TIMEOUT', 'CHANNEL_DESKTOP_UNAVAILABLE'].includes(failure.code ?? '')
          if (view.value) view.value = { ...view.value, frame: null }
          error.value = sessionLost.value ? lostSessionMessage : failure.message
        }
      }
    }
  } catch (cause) {
    if (usable()) {
      if (action === 'confirm') execution.value = { ...execution.value, state: 'unknown', confirmationDigest: null, reason: '提交结果待核对，请勿重复发布' }
      error.value = describeApiFailure(cause, action === 'confirm' ? '发布结果待核对，请勿重复提交' : '自动填表失败').message
      // A lost confirmation response is never retried. Re-read the durable intent ledger.
      try { execution.value = await getPublicationExecution(props.publication.jobId, execution.value.id) } catch { /* Retain existing evidence. */ }
    }
  } finally { busy.value = false; preparing.value = false }
}
async function refreshPublicationStatus() {
  if (!props.publication || !execution.value || busy.value || !usable()) return
  busy.value = true; error.value = ''
  try {
    const result = await getPublicationExecution(props.publication.jobId, execution.value.id)
    if (usable()) execution.value = result
  } catch (cause) {
    if (usable()) error.value = describeApiFailure(cause, '任务状态读取失败，已保留现有结果，请勿重复发布').message
  } finally { busy.value = false }
}
async function openPublicationStatus() {
  if (!props.publication || !execution.value || busy.value || !usable()) return
  if (['unknown', 'submitted', 'pending_review', 'published'].includes(execution.value.state)) {
    discardInput(); busy.value = true; error.value = ''; clearTimeout(timer)
    try {
      const result = await actPublicationExecution(props.publication.jobId, execution.value, 'close')
      if (!usable()) return
      execution.value = result
      view.value = null
    } catch (cause) {
      if (usable()) error.value = describeApiFailure(cause, '原平台会话未能关闭，暂不能进行独立核对。').message
      return
    } finally { busy.value = false }
  }
  if (usable()) statusOpen.value = true
}
async function inspectPlatform() {
  if (busy.value || !usable()) return
  if (view.value) view.value = { ...view.value, frame: null }
  manualPlatform.value = true
  await refresh()
}
watch(dialog, node => { if (node && !node.open) node.showModal() }, { flush: 'post' })
watch(busy, value => { if (!value && closeRequested.value) void close() }, { flush: 'post' })
onMounted(async () => {
  window.addEventListener('blur', cancelGesture)
  document.addEventListener('visibilitychange', visibilityChanged)
  clock = setInterval(() => { now.value = Date.now() }, 1000)
  try {
    const result = props.inspectionLogin ?? (props.publication ? props.publication.login : await startPersonalLogin(props.connection.id, props.connection.revision))
    if (usable() && result) { accept(result); frameUntil = Date.now() + 45000 }
    else if (result) await cleanup(result)
  } catch (cause) { if (usable()) error.value = describeApiFailure(cause, '平台登录页启动失败').message }
  finally { busy.value = false; schedule() }
  if (props.publication && !props.publication.login && !outcomeState.value && usable()) await refresh()
  if (props.inspectionLogin) inspectionPoll = setInterval(() => {
    if (usable() && active.value && !document.hidden && !busy.value && !gesture && !pointerHeld && !actions.length && !composing) void refresh(false)
  }, 1500)
  if (props.publication?.autoPrepare && usable()) await publicationAction('prepare')
})
onBeforeUnmount(() => {
  window.removeEventListener('blur', cancelGesture)
  document.removeEventListener('visibilitychange', visibilityChanged)
  alive = false; clearTimeout(timer); clearInterval(clock); clearInterval(inspectionPoll); gesture = null; discardInput()
  if (!busy.value) void cleanup(view.value)
})
</script>

<template>
  <section v-if="!publicationModal" class="publication-background" :class="{ 'publication-working': preparing || busy }" :aria-busy="preparing || busy" aria-label="BOSS 后台填报状态">
    <div v-if="preparing || busy" class="publication-progress" role="status" aria-live="polite">
      <LoaderCircle class="publication-spinner" :size="32" aria-hidden="true" />
      <h4>正在自动填报岗位</h4><p>正在等待平台就绪、进入职位管理并核对填报内容...</p><p>完成后将弹出完整预览，等待你确认发布。</p>
    </div>
    <template v-else>
      <h4>自动填报已暂停，尚未发布</h4>
      <p v-if="execution?.reason" role="status">{{ execution.reason }}</p>
      <p v-if="error" role="alert" class="error-note">{{ error }}</p>
      <p v-if="sessionUnavailable" role="status">{{ lostSessionMessage }}</p>
      <div class="publication-background-actions"><button type="button" class="btn" :disabled="sessionUnavailable" @click="publicationAction('prepare')"><RefreshCw :size="16" />重试自动填报</button>
        <button type="button" class="btn btn-ghost" @click="inspectPlatform">查看平台</button><button type="button" class="btn btn-ghost" @click="close">关闭任务</button>
        <button v-if="closeFailed" type="button" class="btn btn-ghost" @click="emit('closed')">退出查看，保留任务</button>
      </div>
    </template>
  </section>
  <dialog v-else ref="dialog" class="channel-login-dialog" aria-labelledby="channel-login-title" @cancel.prevent="close">
    <header><div><h3 id="channel-login-title">{{ inspectionLogin ? 'BOSS 职位管理' : publication ? 'BOSS 岗位发布' : 'BOSS 直聘登录' }}</h3><span>{{ connection.label }}</span></div><button type="button" class="login-icon" title="关闭窗口" aria-label="关闭登录窗口" @click="close"><X :size="20" /></button></header>
    <div v-if="preparing" class="publication-progress" role="status" aria-live="polite" aria-busy="true">
      <LoaderCircle class="publication-spinner" :size="32" aria-hidden="true" />
      <h4>正在自动填报岗位</h4>
      <p>正在进入职位管理、填写岗位内容并核对平台结果...</p>
      <p>填报完成后等待你确认，不会自动发布。</p>
    </div>
    <template v-else>
    <section v-if="outcomeState" class="publication-outcome" :class="{ 'publication-outcome-uncertain': ['unknown', 'submitting'].includes(outcomeState) }" aria-label="发布结果" role="status" aria-live="polite">
      <h4>{{ executionLabels[outcomeState] }}</h4>
      <p>{{ outcomeDescriptions[outcomeState] }}</p>
      <p v-if="execution?.reason && !['提交结果待核对，请勿重复发布', '平台已返回发布结果', executionLabels[outcomeState]].includes(execution.reason)">{{ execution.reason }}</p>
      <button v-if="!submitting" type="button" class="btn" :disabled="busy" @click="refreshPublicationStatus"><RefreshCw :size="16" />刷新任务状态</button>
    </section>
    <section v-if="outcomeState && outcomeState !== 'submitting'" aria-label="原发布窗口画面">
      <h4>原发布窗口</h4>
      <button type="button" class="btn btn-ghost" :disabled="busy || sessionUnavailable || !view?.sessionId" @click="refresh()"><RefreshCw :size="16" />刷新原窗口画面</button>
      <p>此画面仅供核对，不是本次发布成功回执；不会再次提交。</p>
      <img v-if="resultFrame" class="publication-result-frame" :src="resultFrame.image" alt="提交后的原 BOSS 窗口只读画面" width="1280" height="800" />
    </section>
    <template v-else>
      <p role="status" class="login-status">{{ cliAuthorization ? view?.loginFeedback?.reason || status : execution ? executionLabels[execution.state] : inspectionLogin && waiting ? '平台会话已连接' : status }}</p>
      <p v-if="execution?.reason && execution.reason !== executionLabels[execution.state]" class="login-status">{{ execution.reason }}</p>
    </template>
    <p v-if="active" class="login-status" :class="{ 'error-note': remaining <= 60 }">{{ inspectionLogin ? '平台窗口' : '登录窗口' }}剩余 {{ remainingTime }}<span v-if="remaining <= 60">，即将到期</span></p>
    <p v-if="error" role="alert" class="error-note">{{ error }}</p>
    <p v-if="closeRequested" role="status" aria-live="polite">当前平台操作完成后将立即关闭并释放登录会话。</p>
    <ChannelGuidedLogin v-if="guidedLogin && view && active" :view="view" :mode="loginMode" :mode-pending="!!requestedMode" :busy="busy" :verifying="verifyingLogin" :pending="pendingLoginAction" @select="selectLoginMode" @action="act($event)" @verify="verifyLogin" />
    <ChannelSmsLogin v-else-if="waiting && !inspectionLogin && view?.smsLoginProtocol === 1" :disabled="busy || !!gesture || pointerHeld" :feedback="view.smsFeedback" @action="act($event)" />
    <div v-if="view?.frame && waiting && showLoginScreen" class="login-screen-scroll" :aria-busy="busy">
      <textarea ref="keyboard" class="login-keyboard" :style="inputPosition" aria-label="平台登录键盘输入" autocomplete="off" autocapitalize="off" :spellcheck="false"
        :disabled="!!publication && (!waiting || busy)"
        @input="keyboardInput" @keydown="keydown" @paste="paste" @compositionstart="compositionStart" @compositionend="compositionEnd" />
      <img :src="view.frame.image" alt="BOSS 直聘账号登录画面" width="1280" height="800" draggable="false" :style="{ width: `${zoom}%` }"
        @pointerdown.prevent="pointerDown" @pointermove.prevent="pointerMove" @pointerup.prevent="pointerUp" @pointercancel="cancelGesture" @lostpointercapture="cancelGesture" />
    </div>
    <div v-else-if="!view?.cliLogin && !execution?.snapshot && !outcomeState && (!guidedLogin || !view?.frame)" class="login-placeholder" :aria-busy="busy || !!requestedMode"><LoaderCircle v-if="busy || requestedMode" class="publication-spinner" :size="24" aria-hidden="true" /><p>{{ status }}</p></div>
    <section v-if="execution?.snapshot" class="publication-snapshot" aria-label="平台发布内容核对">
      <h4>{{ submissionAttempted ? '提交前核对内容（非发布回执）' : view?.cliLogin ? 'BOSS 待提交内容' : '平台实际内容' }}</h4>
      <dl><template v-for="(value, label) in execution.snapshot.identity" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></template>
        <template v-for="(value, label) in execution.snapshot.fields" :key="label"><dt>{{ label }}</dt><dd>{{ value || '未填写' }}</dd></template>
        <dt>电话交换助手</dt><dd>{{ { enabled: '已勾选', disabled: '未勾选', unavailable: '无可用权益，未开启' }[execution.snapshot.assistant] }}</dd></dl>
      <p v-for="warning in execution.snapshot.warnings" :key="warning" class="error-note">{{ warning }}</p>
      <p v-if="execution.state === 'awaiting_confirmation'" class="login-status">{{ canConfirm ? '确认有效期内可发布' : '确认已过期，请重新填表核对' }}</p>
    </section>
    <details v-if="execution?.snapshot && view?.frame && !waiting && !submissionAttempted" class="publication-platform-view">
      <summary>平台画面</summary>
      <div class="login-screen-scroll"><img :src="view.frame.image" alt="平台填表后画面" width="1280" height="800" draggable="false" style="width: 100%" /></div>
    </details>
    <div v-if="active && !view?.cliLogin" class="login-tools">
      <button type="button" class="login-icon" title="刷新" aria-label="刷新登录画面" :disabled="busy" @click="reloadPage"><RefreshCw :size="17" /></button>
    </div>
    <div v-if="waiting && showLoginScreen && !view?.cliLogin" class="login-tools">
      <label class="login-zoom">画面缩放<input v-model.number="zoom" type="range" min="100" max="250" step="25" :disabled="busy" /></label>
      <button type="button" class="login-icon" title="切换输入框" aria-label="切换输入框" :disabled="busy" @click="act({ kind: 'key', key: 'Tab' })"><ArrowRightToLine :size="17" /></button>
      <button type="button" class="login-icon" title="删除一个字符" aria-label="删除一个字符" :disabled="busy" @click="act({ kind: 'key', key: 'Backspace' })"><Delete :size="17" /></button>
      <button type="button" class="login-icon" title="确认输入" aria-label="确认输入" :disabled="busy" @click="act({ kind: 'key', key: 'Enter' })"><CornerDownLeft :size="17" /></button>
      <details class="login-fallback"><summary>备用输入</summary><form class="login-input" @submit.prevent="enterText"><label for="channel-login-text">登录输入</label><input id="channel-login-text" v-model="text" type="password" maxlength="256" autocomplete="off" :disabled="busy" /><button class="login-icon" type="submit" title="发送输入内容" aria-label="发送输入内容" :disabled="busy || !text"><Send :size="17" /></button></form></details>
    </div>
    </template>
    <footer>
      <button class="btn btn-ghost" type="button" @click="close">{{ closeRequested ? '正在关闭…' : '关闭' }}</button>
      <button v-if="publication && execution && !preparing" class="btn" type="button" :disabled="busy" @click="openPublicationStatus"><Eye :size="16" />查看当前状态</button>
      <button v-if="publication && closeFailed" class="btn btn-ghost" type="button" :disabled="busy" @click="emit('closed')">退出查看，保留任务</button>
      <template v-if="execution">
        <button v-if="!preparing && ['waiting_login', 'needs_attention', 'awaiting_confirmation'].includes(execution.state)" class="btn" type="button" :disabled="busy || sessionUnavailable" @click="publicationAction('prepare')"><RefreshCw :size="16" />{{ execution.state === 'awaiting_confirmation' ? '重新填表核对' : '继续自动填表' }}</button>
        <button v-if="!preparing && execution.state === 'awaiting_confirmation'" class="btn save-login" type="button" :disabled="busy || !canConfirm" @click="publicationAction('confirm')"><Send :size="16" />确认真实发布</button>
      </template>
      <button v-else-if="waiting && !inspectionLogin && !guidedLogin" class="btn save-login" type="button" :disabled="savingLogin" @click="saveLogin">{{ savingLogin ? '正在保存...' : '完成登录并保存' }}</button>
    </footer>
  </dialog>
  <ChannelPublicationStatusDialog v-if="statusOpen && publication && execution" :job-id="publication.jobId" :connection-id="connection.id" :label="connection.label" :execution="execution" @closed="statusOpen = false" />
</template>

<style scoped>
.channel-login-dialog { width: min(1100px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); overflow: auto; border: 1px solid #d8e1eb; border-radius: 8px; padding: 20px; color: #243146; }
.channel-login-dialog::backdrop { background: rgb(20 30 42 / .45); }
.publication-background { border-top: 1px solid #d8e1eb; padding: 20px 0; margin-top: 16px; font-size: 14px; line-height: 1.7; overflow-wrap: anywhere; }
.publication-working { position: fixed; inset: 0; z-index: 1000; margin: 0; padding: 24px; border: 0; display: grid; place-items: center; background: rgb(255 255 255 / .96); }
.publication-background h4 { font-size: 16px; margin: 0 0 12px; }.publication-background p { margin: 8px 0; }
.publication-background-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
.publication-progress { min-height: 280px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; text-align: center; padding: 24px; }
.publication-progress h4 { margin: 0; font-size: 17px; }.publication-progress p { margin: 0; font-size: 14px; line-height: 1.7; overflow-wrap: anywhere; }
.publication-spinner { color: #139eaa; animation: publication-spin 1s linear infinite; flex-shrink: 0; }
@keyframes publication-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .publication-spinner { animation: none; } }
.publication-snapshot { margin-top: 20px; border-top: 1px solid #d8e1eb; padding-top: 12px; }
.publication-snapshot h4 { font-size: 15px; margin: 0 0 12px; }
.publication-snapshot dl { display: grid; grid-template-columns: minmax(80px, 120px) minmax(0, 1fr); gap: 8px 16px; font-size: 13px; line-height: 1.7; }
.publication-snapshot dt { color: #5b6575; }.publication-snapshot dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.publication-platform-view { margin-top: 12px; font-size: 13px; }.publication-platform-view summary { cursor: pointer; padding: 8px 0; }
.publication-result-frame { width: 100%; max-width: 100%; height: auto; }
header { position: sticky; top: -20px; z-index: 2; display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 8px 0; background: #fff; border-bottom: 1px solid #e6ebf1; } h3 { margin: 0 0 6px; font-size: 17px; } header span { font-size: 13px; color: #5b6575; overflow-wrap: anywhere; }
.login-status { font-size: 13px; line-height: 1.7; padding: 12px 0; margin: 0; }
.publication-outcome { margin-top: 16px; padding: 14px 0 14px 16px; border-left: 3px solid #168263; color: #243146; overflow-wrap: anywhere; }
.publication-outcome-uncertain { border-left-color: #ad770c; }
.publication-outcome h4 { margin: 0 0 8px; font-size: 16px; }.publication-outcome p { margin: 8px 0; font-size: 14px; line-height: 1.7; }
.login-screen-scroll { position: relative; overflow: auto; max-width: 100%; border: 1px solid #d8e1eb; background: #f3f5f8; }
.login-screen-scroll:focus-within { outline: 2px solid #139eaa; outline-offset: 1px; }
.login-keyboard { position: absolute; width: 1px; height: 1px; opacity: 0; padding: 0; border: 0; resize: none; pointer-events: none; font-size: 16px; }
.login-placeholder { min-height: 240px; height: min(56dvh, 560px); display: grid; place-items: center; padding: 24px; box-sizing: border-box; background: #f3f5f8; }
.login-placeholder p { max-width: 100%; margin: 0; text-align: center; overflow-wrap: anywhere; font-size: 14px; line-height: 1.7; }
img { display: block; height: auto; max-width: none; aspect-ratio: 8 / 5; touch-action: none; user-select: none; }
.login-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding-top: 14px; }
.login-icon { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; flex-shrink: 0; border: 1px solid #d8e1eb; background: #fff; border-radius: 6px; color: #38526c; }
.login-icon:disabled { opacity: .45; cursor: not-allowed; }.login-zoom { display: flex; align-items: center; gap: 8px; font-size: 12px; }.login-zoom input { width: 100px; }
.login-input { display: flex; align-items: center; gap: 8px; flex: 1 1 260px; min-width: 0; }.login-input label { font-size: 12px; white-space: nowrap; }.login-input input { width: 100%; min-width: 0; padding: 8px; border: 1px solid #b6c3d3; border-radius: 6px; }
.login-fallback { flex: 1 1 260px; min-width: 0; font-size: 12px; }.login-fallback summary { cursor: pointer; }.login-fallback[open] .login-input { margin-top: 8px; }
footer { position: sticky; bottom: -20px; z-index: 2; display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; padding: 12px 0 8px; background: #fff; border-top: 1px solid #e6ebf1; }.btn { border-radius: 6px; }
@media(max-width: 600px) { .channel-login-dialog { padding: 12px; }.login-input { flex-basis: 100%; } }
</style>
