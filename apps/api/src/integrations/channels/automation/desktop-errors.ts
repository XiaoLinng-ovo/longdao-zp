import { ChannelLoginError } from './login-store.js'

const messages: Record<string, string> = {
  DESKTOP_FRAME_NOT_READY: '平台画面正在加载，请稍后刷新；尚未确认登录成功',
  DESKTOP_BROWSER_CLOSED: '平台浏览器已关闭，请关闭旧任务后重新打开平台',
  DESKTOP_SESSION_INACTIVE: '平台会话已失效，请关闭旧任务后重新打开平台',
  PUBLICATION_CONTENT_INVALID: '发布内容不符合平台要求，请检查发布草稿',
  PUBLICATION_PREPARE_FAILED: '平台填表执行异常，请查看平台画面',
  PUBLICATION_CONFIRMATION_STALE: '平台表单确认已失效，无法继续本次确认',
  CHANNEL_DESKTOP_TIMEOUT: '平台执行器响应超时，请在渠道账号的运行会话区域检查并恢复。若已确认发布，请先核对平台结果',
  CHANNEL_DESKTOP_UNAVAILABLE: '平台执行器连接异常，无法确认浏览器状态，请关闭任务后重试',
}

// Never forward arbitrary worker text, URLs, credentials or tracebacks to API clients.
export function desktopError(code: unknown): ChannelLoginError {
  const safe = typeof code === 'string' && Object.hasOwn(messages, code) ? code : 'CHANNEL_DESKTOP_UNAVAILABLE'
  return new ChannelLoginError(503, safe, messages[safe]!)
}
