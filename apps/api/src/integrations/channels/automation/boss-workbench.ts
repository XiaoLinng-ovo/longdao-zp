import { createHash } from 'node:crypto'
import type { ChannelConnectionScope } from '@smartrecruit-pro/contracts'
import { HttpError } from '../../../http.js'
import type { ResumeImportService } from '../../../recruiting/resume-import.js'
import { ChannelJobBindingError, type ChannelJobBindingStore } from './job-binding-store.js'
import type { LocalChannelLoginService } from './login-service.js'

type Json = Record<string, unknown>
type Run = (args: readonly string[], command: string) => Promise<Json>
const obj = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const rows = (value: Json, keys: string[]) => (keys.map(key => value[key]).find(Array.isArray) ?? []).map(obj)
const text = (value: unknown, max = 500) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const first = (row: Json, ...keys: string[]) => keys.map(key => text(row[key])).find(Boolean) ?? ''
export function numericBossId(value: unknown): string | undefined {
  const str = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  return typeof str === 'string' && /^[1-9][0-9]{0,29}$/u.test(str) ? str : undefined
}
const external = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.=~-]{0,255}$/u.test(value) ? value : undefined
const jobKey = (row: Json) => external(row.encryptJobId) ?? external(row.encryptId)
const friendKey = (row: Json) => row.friendSource == null || row.friendSource === 0 ? numericBossId(row.friendId) ?? numericBossId(row.uid) : undefined
const geekKey = (row: Json) => external(row.encryptGeekId) ?? external(row.encryptUid) ?? external(row.encryptFriendId)
const invalid = () => new HttpError(400, 'BOSS_WORKBENCH_INPUT_INVALID', 'BOSS 操作参数无效')
const missing = () => new HttpError(409, 'BOSS_WORKBENCH_TARGET_CHANGED', '本页未返回该目标，请刷新列表后重新选择')
const pageNum = (value: unknown) => {
  if (value === undefined) return 1
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 200) throw invalid()
  return value
}
const paging = (data: Json, page: number) => ({ page, hasMore: page === 200 ? false : (obj(data.cliPagination).hasMore ?? null) })
const secure = (value: unknown) => typeof value === 'string' && value.length <= 2048 && /^[!-~]+$/u.test(value) && !value.startsWith('-') && value !== '[REDACTED]' ? value : undefined
const optionValue = (value: unknown, max = 512, allowEmpty = false) => {
  const str = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  return typeof str === 'string' && str.length <= max && (allowEmpty || str.length > 0) && !/[\x00-\x1f\x7f]/u.test(str) ? str : undefined
}
const cliOption = (flag: string, value: string) => [`${flag}=${value}`]
const jobDetailView = (data: Json) => {
  const job = Object.keys(obj(data.job)).length ? obj(data.job) : data
  return {
    id: jobKey(data) ?? jobKey(job) ?? '',
    title: first(job, 'jobName', 'positionName', 'title', 'name') || first(data, 'jobName', 'positionName', 'title', 'name'),
    status: first(job, 'jobStatusDesc', 'statusDesc', 'status') || first(data, 'jobStatusDesc', 'statusDesc'),
    city: first(job, 'cityName', 'city', 'workArea') || first(data, 'cityName', 'city'),
    salary: first(job, 'salaryDesc', 'salary') || first(data, 'salaryDesc', 'salary'),
    experience: first(job, 'experienceName', 'experienceDesc', 'experience') || first(data, 'experienceName', 'experience'),
    education: first(job, 'degreeName', 'degree') || first(data, 'degreeName', 'degree'),
    description: text(job.postDescription, 8000) || text(job.description, 8000) || text(job.jobDescription, 8000)
      || text(data.postDescription, 8000) || text(data.description, 8000),
  }
}
const mime = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', png: 'image/png', jpg: 'image/jpeg' }
const candidateFilters = (body: Json) => {
  const specs = [['city', '--city'], ['experience', '--experience'], ['degree', '--degree'], ['age', '--age'],
    ['schoolLevel', '--school-level'], ['activeness', '--activeness'], ['candidateSource', '--source'], ['salary', '--salary']] as const
  const args: string[] = []
  for (const [key, flag] of specs) {
    const value = body[key]
    if (value === undefined || value === '') continue
    if (typeof value !== 'string' || value.length > 64 || !/^[A-Za-z0-9_,.-]+$/u.test(value)) throw invalid()
    args.push(...cliOption(flag, value))
  }
  if (body.select !== undefined && typeof body.select !== 'boolean') throw invalid()
  if (body.select === true) args.push('--select')
  return args
}
const filterPolicy = { version: 1, experience: { kind: 'any' }, minimumEducation: null } as const

export function bossArtifactKey(scope: ChannelConnectionScope, jobId: string, externalJobId: string, subject: string, artifact: string) {
  const hash = createHash('sha256').update(JSON.stringify([scope.organizationId, scope.ownerUserId, scope.connectionId, jobId, externalJobId, subject, artifact])).digest('hex')
  const batchId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`
  return { batchId, fileId: `boss-cli:${hash}` }
}

export function bossMessage(row: Json, friendId: string) {
  const id = numericBossId(row.mid), body = obj(row.body), sender = obj(row.from), link = obj(body.hyperLink)
  const incoming = numericBossId(sender.uid) === friendId && (sender.source == null || sender.source === 0)
  // The CLI revalidates sender, message type and access before either attachment operation.
  const attachment = incoming && (link.hyperLinkType === 1 || link.hyperLinkType === 9)
  const content = first(body, 'text', 'content') || first(row, 'text', 'content', 'pushText')
  const dialog = obj(body.dialog)
  const request = incoming && body.type === 7 && dialog.type === 2 && dialog.operated === false
  return { id, incoming, text: content, attachment: !!id && attachment, request: !!id && request,
    time: typeof row.time === 'number' && Number.isSafeInteger(row.time) ? row.time : null }
}

export function onlineResumeText(data: Json): string {
  const labels: Record<string, string> = { name: '姓名', degree: '学历', work_years: '工作年限', position: '职位', salary: '薪资', city: '城市',
    company: '公司', department: '部门', start: '开始时间', end: '结束时间', responsibility: '职责', performance: '业绩',
    role: '角色', description: '描述', achievement: '成果', school: '院校', major: '专业' }
  const line = (key: string, value: unknown) => text(value, 8000) ? `${labels[key]}：${text(value, 8000)}` : ''
  const block = (label: string, source: unknown, keys: string[]) => {
    const entries = (Array.isArray(source) ? source.slice(0, 100) : [source]).map(row => keys.map(key => line(key, obj(row)[key])).filter(Boolean).join('\n')).filter(Boolean)
    return entries.length ? `${label}\n${entries.join('\n\n')}` : ''
  }
  const sections = [block('基本信息', data.basic, ['name', 'degree', 'work_years']), block('求职意向', data.expectation, ['position', 'salary', 'city']),
    block('工作经历', data.work_experience, ['company', 'position', 'department', 'start', 'end', 'responsibility', 'performance']),
    block('项目经历', data.project_experience, ['name', 'role', 'start', 'end', 'description', 'achievement']),
    block('教育经历', data.education, ['school', 'major', 'degree', 'start', 'end'])]
  const certs = Array.isArray(data.certifications) ? data.certifications.slice(0, 100).map(value => text(value)).filter(Boolean) : []
  if (certs.length) sections.push(`资格证书\n${certs.join('\n')}`)
  return sections.filter(Boolean).join('\n\n')
}

export async function runBossWorkbench(input: { scope: ChannelConnectionScope; revision: number; jobId: string; body: Json;
  login: Pick<LocalChannelLoginService, 'withBossCli'>; bindings: Pick<ChannelJobBindingStore, 'listForJob' | 'record' | 'resolve' | 'removeForJob'>;
  imports: () => Pick<ResumeImportService, 'findBossBatch' | 'importBossFile'> }) {
  const { scope, jobId, revision, body, login, bindings } = input
  const action = body.action
  if (typeof action !== 'string' || !['mapped', 'jobs', 'detail', 'bind', 'unbind', 'online', 'offline', 'list', 'summaries', 'resume', 'import-online',
    'greet', 'collect', 'location', 'exchange', 'messages', 'reply', 'request', 'accept', 'import-attachment'].includes(action)) throw invalid()
  if (['bind', 'unbind', 'online', 'offline', 'import-online', 'greet', 'collect', 'location', 'exchange', 'reply', 'request', 'accept', 'import-attachment'].includes(action)
    && body.confirmed !== true) throw invalid()
  if (action === 'mapped') return { jobIds: await bindings.listForJob(jobId) }
  const page = pageNum(body.page)
  const job = external(body.externalJobId)
  const keyword = text(body.keyword, 100)
  if (action !== 'jobs' && !job) throw invalid()
  if (action === 'unbind') {
    try { await bindings.removeForJob(jobId, job!) }
    catch (error) { if (error instanceof ChannelJobBindingError) throw missing(); throw error }
    return { jobIds: await bindings.listForJob(jobId) }
  }
  const sources = ['applications', 'chat', 'recommendations', 'candidates'] as const
  const source = sources.find(value => body.source === value)
  const list = async (run: Run, kind: typeof sources[number]) => {
    if (kind === 'candidates' && (!keyword || keyword.startsWith('-'))) throw invalid()
    const filters = kind === 'candidates' ? candidateFilters(body) : []
    const data = await run(['hr', kind, ...filters, ...(kind === 'candidates' ? [keyword] : []), '--job-id', job!, '--page', String(page),
      ...(kind === 'chat' ? ['--summary-limit', '0'] : [])], `hr.${kind}`)
    return { data, records: rows(data, kind === 'applications' || kind === 'chat' ? ['friendList', 'result', 'list', 'items'] : ['geekList', 'result', 'list', 'items']) }
  }
  const mapped = action !== 'jobs' && action !== 'detail' && action !== 'bind'
  const assertMapped = async () => {
    try { if ((await bindings.resolve(job!)).jobId !== jobId) throw missing() }
    catch (error) { if (error instanceof ChannelJobBindingError) throw missing(); throw error }
  }
  if (mapped) await assertMapped()
  const result = await login.withBossCli(scope, revision, async run => {
    if (mapped) await assertMapped()
    if (action === 'detail') {
      const data = await run(['hr', 'jobs', 'detail', job!], 'hr.jobs.detail')
      return { detail: jobDetailView(data) }
    }
    if (action === 'summaries') {
      const labelId = body.labelId === undefined ? 0 : body.labelId
      const limit = body.limit === undefined ? 50 : body.limit
      if (!Number.isInteger(labelId) || (labelId as number) < 0 || (labelId as number) > 2
        || !Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw invalid()
      const data = await run(['hr', 'last-messages', '--job-id', job!, '--page', String(page),
        '--label-id', String(labelId), '--limit', String(limit)], 'hr.last-messages')
      return { ...paging(data, page), items: rows(data, ['messages']).flatMap(row => {
        const id = numericBossId(row.friendId)
        if (!id) return []
        const unread = typeof row.unread === 'number' && Number.isSafeInteger(row.unread) ? Math.max(0, Math.min(row.unread, 100000)) : null
        return [{ id, unread, status: text(row.msg_status, 80), lastMessage: text(row.last_msg, 1000), time: text(row.last_time, 80) }]
      }) }
    }
    if (action === 'jobs' || action === 'bind' || action === 'online' || action === 'offline') {
      const data = await run(['hr', 'jobs', 'list', '--page', String(page)], 'hr.jobs.list')
      const items = rows(data, ['jobList', 'items', 'list', 'data'])
      if (action === 'jobs') return { ...paging(data, page), items: items.flatMap(row => {
        const id = jobKey(row)
        return id ? [{ id, title: first(row, 'jobName', 'positionName', 'title', 'name'), status: first(row, 'jobStatusDesc', 'statusDesc'),
          city: first(row, 'cityName', 'city'), salary: first(row, 'salaryDesc', 'salary') }] : []
      }) }
      const matches = items.filter(row => jobKey(row) === job)
      if (matches.length !== 1) throw missing()
      if (action === 'bind') {
        if (body.confirmed !== true) throw invalid()
        try { await bindings.record({ jobId, externalJobId: job!, filterPolicy }) }
        catch (error) { if (error instanceof ChannelJobBindingError) throw new HttpError(409, error.code, '该 BOSS 职位已有岗位关联，未覆盖原关联'); throw error }
        return { jobIds: await bindings.listForJob(jobId) }
      }
      if (body.confirmed !== true) throw invalid()
      const changed = await run(['hr', 'jobs', action, job!], `hr.jobs.${action}`)
      if (changed.job_id !== job) throw new HttpError(503, 'BOSS_JOB_STATUS_UNKNOWN', '未收到匹配的状态回执，请在 BOSS 核对')
      return { done: true }
    }
    if (!source) throw invalid()
    const { data, records } = await list(run, source)
    const isConversation = source === 'applications' || source === 'chat'
    const rowKey = isConversation ? friendKey : geekKey
    if (action === 'list') return { ...paging(data, page), items: records.flatMap(row => {
      const id = rowKey(row)
      return id ? [{ id, name: first(row, 'name', 'geekName'), title: first(row, 'expectPosition', 'jobName', 'title'),
        education: first(row, 'degreeCategory', 'degreeName'), experience: first(row, 'workYearDesc', 'experience'),
        hasOnlineResume: isConversation || !!(geekKey(row) && secure(row.securityId)), conversation: isConversation }] : []
    }) }
    const subject = isConversation ? numericBossId(body.subject) : external(body.subject)
    if (!subject) throw invalid()
    const matches = records.filter(row => rowKey(row) === subject)
    if (matches.length !== 1) throw missing()
    const row = matches[0]!
    if (action === 'greet' || action === 'collect') {
      if (source !== 'recommendations' || isConversation) throw invalid()
      const geek = geekKey(row), security = secure(row.securityId)
      if (!geek || !security) throw new HttpError(409, 'BOSS_CANDIDATE_ACTION_UNAVAILABLE', 'BOSS 未返回该推荐候选人的操作凭据')
      if (action === 'collect') {
        const receipt = await run(['hr', 'collect', ...cliOption('--geek-id', geek), ...cliOption('--security-id', security), '--yes'], 'hr.collect')
        if (receipt.collected !== true || external(receipt.geek_id) !== geek)
          throw new HttpError(503, 'BOSS_CLI_RESULT_UNKNOWN', '未收到匹配的收藏回执，请在 BOSS 核对，勿重复操作')
        return { done: true }
      }
      const message = text(body.message, 1000)
      if (!message || message.length !== String(body.message).trim().length || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(message)) throw invalid()
      const expectId = optionValue(row.expectId)
      const lid = row.lid == null ? '' : optionValue(row.lid, 512, true)
      const suid = row.suid == null ? '' : optionValue(row.suid, 512, true)
      if (!expectId || lid === undefined || suid === undefined) throw new HttpError(409, 'BOSS_GREET_UNAVAILABLE', 'BOSS 未返回该候选人的开聊参数')
      const receipt = await run(['hr', 'greet',
        ...cliOption('--geek-id', geek), ...cliOption('--job-id', job!), ...cliOption('--expect-id', expectId),
        ...cliOption('--lid', lid), ...cliOption('--security-id', security), ...(suid ? cliOption('--suid', suid) : []),
        ...cliOption('--message', message), '--yes'], 'hr.greet')
      if (receipt.sent !== true || external(receipt.geek_id) !== geek || external(receipt.job_id) !== job)
        throw new HttpError(503, 'BOSS_CLI_RESULT_UNKNOWN', '未收到匹配的首次招呼回执，请在 BOSS 核对，勿重复发送')
      return { done: true }
    }
    if (action === 'resume' || action === 'import-online') {
      const geek = geekKey(row), security = secure(row.securityId)
      if (!isConversation && (!geek || !security)) throw new HttpError(409, 'BOSS_ONLINE_RESUME_UNAVAILABLE', 'BOSS 未提供该候选人的在线简历凭据')
      const data = await run(['hr', 'resume', '--job-id', job!, ...(isConversation ? ['--conversation-id', subject] : [geek!, '--security-id', security!])], 'hr.resume.show')
      const resume = onlineResumeText(data)
      if (!resume) throw new HttpError(404, 'BOSS_ONLINE_RESUME_EMPTY', 'BOSS 未返回可用在线简历内容')
      if (action === 'resume') return { resume }
      return { artifact: { ...bossArtifactKey(scope, jobId, job!, geek ?? subject, 'online:' + createHash('sha256').update(resume).digest('hex')),
        filename: 'boss-online-resume.txt', mimeType: 'text/plain', bytes: Buffer.from(resume, 'utf8') } }
    }
    if (!isConversation) throw invalid()
    if (action === 'messages') {
      const before = body.before === undefined ? undefined : numericBossId(body.before)
      if (body.before !== undefined && !before) throw invalid()
      const history = await run(['hr', 'chatmsg', subject, '--count', '40', ...(before ? ['--max-msg-id', before] : [])], 'hr.chatmsg')
      const cursor = obj(history.cliPagination)
      return { nextMessageId: cursor.hasMore === false ? null : numericBossId(cursor.nextMessageId) ?? null,
        messages: rows(history, ['messages', 'items', 'list']).map(item => bossMessage(item, subject)) }
    }
    if (body.confirmed !== true) throw invalid()
    if (action === 'location') {
      const receipt = await run(['hr', 'location', subject, '--yes'], 'hr.location')
      if (receipt.sent !== true || numericBossId(receipt.friend_id) !== subject)
        throw new HttpError(503, 'BOSS_CLI_RESULT_UNKNOWN', '未收到匹配的工作地点发送回执，请在 BOSS 核对，勿重复发送')
      return { done: true }
    }
    if (action === 'exchange') {
      const exchangeType = body.exchangeType === 'wechat' ? 'wechat' : body.exchangeType === 'phone' ? 'phone' : undefined
      if (!exchangeType) throw invalid()
      const receipt = await run(['hr', 'resume', '--exchange', '--friend-id', subject, '--type', exchangeType], 'hr.resume.exchange')
      const returnedFriend = numericBossId(receipt.friendId) ?? numericBossId(receipt.friend_id)
      if (returnedFriend !== subject || (receipt.confirmation !== 'history_observed' && receipt.message !== '联系方式交换请求已发送'))
        throw new HttpError(503, 'BOSS_CLI_RESULT_UNKNOWN', '未收到匹配的联系方式交换回执，请在 BOSS 核对，勿重复发送')
      return { done: true }
    }
    if (action === 'reply') {
      const message = text(body.message, 1000)
      if (!message || message.length !== String(body.message).trim().length || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(message)) throw invalid()
      const receipt = await run(['hr', 'reply', '--', subject, message], 'hr.reply')
      if (receipt.sent !== true || numericBossId(receipt.friend_id) !== subject) throw new HttpError(503, 'BOSS_CLI_RESULT_UNKNOWN', '未收到匹配的发送回执，请在会话核对，勿重复发送')
      return { done: true }
    }
    if (action === 'request') {
      const receipt = await run(['hr', 'request-resume', subject], 'hr.request-resume')
      if (receipt.requested !== true || numericBossId(receipt.friend_id) !== subject)
        throw new HttpError(503, 'BOSS_CLI_RESULT_UNKNOWN', '未收到匹配的索要简历回执，请在会话核对，勿重复发送')
      return { done: true }
    }
    const messageId = numericBossId(body.messageId)
    if (!messageId) throw invalid()
    if (action === 'accept') {
      const receipt = await run(['hr', 'accept-resume', subject, '--message-id', messageId, '--yes'], 'hr.accept-resume')
      if (receipt.accepted !== true || numericBossId(receipt.friend_id) !== subject || numericBossId(receipt.message_id) !== messageId)
        throw new HttpError(503, 'BOSS_CLI_RESULT_UNKNOWN', '未收到匹配的接受简历回执，请在会话核对，勿重复操作')
      return { done: true }
    }
    if (action !== 'import-attachment') throw invalid()
    const key = bossArtifactKey(scope, jobId, job!, subject, 'attachment:' + messageId)
    const previous = await input.imports().findBossBatch(jobId, key.batchId, key.fileId)
    if (previous?.items[0]?.status === 'queued') return { batchId: previous.id, itemStatus: previous.items[0].status }
    const file = await run(['hr', 'download-resume', subject, '--message-id', messageId], 'hr.download-resume')
    if (numericBossId(file.friendId) !== subject || numericBossId(file.messageId) !== messageId || !Buffer.isBuffer(file.bytes))
      throw new HttpError(503, 'BOSS_ATTACHMENT_RECEIPT_INVALID', '附件下载回执无法核验')
    if (typeof file.format !== 'string' || !Object.hasOwn(mime, file.format))
      throw new HttpError(422, 'BOSS_ATTACHMENT_FORMAT_UNSUPPORTED', '已收到附件，但当前支持导入 PDF、DOCX、PNG 或 JPG 附件')
    return { artifact: { ...key, filename: `boss-resume.${file.format}`, mimeType: mime[file.format as keyof typeof mime], bytes: file.bytes } }
  })
  if (!result.artifact) return result
  const { batchId, fileId, filename, mimeType, bytes } = result.artifact
  const old = await input.imports().findBossBatch(jobId, batchId, fileId)
  if (old?.items[0]?.status === 'queued') return { batchId, itemStatus: old.items[0].status }
  const item = await input.imports().importBossFile(jobId, batchId, { clientFileId: fileId, originalFilename: filename, mimeType, sizeBytes: bytes.length }, bytes, scope.ownerUserId)
  return { batchId, itemStatus: item.status }
}
