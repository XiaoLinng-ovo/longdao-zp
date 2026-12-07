import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// UI-only fixture. Platform verification is run separately through the real executor.
const root = resolve(import.meta.dirname, '..')
const require = createRequire(resolve(root, 'web/package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const vue = (await import(pathToFileURL(require.resolve('@vitejs/plugin-vue')).href)).default
const image = 'data:image/jpeg;base64,' + (await readFile(process.argv[2])).toString('base64')
const execution = { id: 'd73be375-4d5e-4a0f-8f10-d5a00ce50030', jobId: 'fixture-job', connectionId: 'fixture-account',
  state: 'unknown', reason: '提交结果待核对，请勿重复发布', updatedAt: '2026-12-07T03:54:46.651Z' }
const live = { sessionId: 'fixture-session', state: 'waiting_login', sequence: 1,
  expiresAt: new Date(Date.now() + 600_000).toISOString(), frame: { image, width: 1280, height: 800 } }
const connection = { id: 'fixture-account', organizationId: 'fixture', ownerUserId: 'fixture', provider: 'boss', label: 'BOSS 测试账号', status: 'session_saved', revision: 1, automationEnabled: true }
const api = 'export async function getPublicationExecution(){return ' + JSON.stringify(execution) + '};'
  + 'export async function openPublicationInspection(){return {inspection:await inspectPublicationExecution(),login:' + JSON.stringify(live) + ',connection:' + JSON.stringify(connection) + '}};'
  + 'export async function inspectPublicationExecution(){await new Promise(r=>setTimeout(r,500));return ' + JSON.stringify({
    state: 'not_found', conclusion: 'failed', title: 'JAVA工程师', reason: 'BOSS 职位管理的全部状态列表中，按该岗位名称搜索返回暂无数据。',
    evidence: ['职位管理', '全部', '搜索职位名称：JAVA工程师', '暂无数据'], checkedAt: new Date().toISOString(),
    frame: { image, width: 1280, height: 800 },
  }) + '}'
const entry = "import {createApp,h} from 'vue';import Dialog from '/src/modules/channels/components/ChannelPublicationStatusDialog.vue';"
  + "import {authSession} from '/src/modules/auth/session';Object.assign(authSession,{sessionId:'fixture',user:{id:'fixture',workspaceId:'fixture'}});"
  + 'createApp({render:()=>h(Dialog,{jobId:"fixture-job",connectionId:"fixture-account",label:"BOSS 测试账号",execution:' + JSON.stringify(execution) + '})}).mount("#app")'
const server = await createServer({ root: resolve(root, 'web'), configFile: false, plugins: [{
  name: 'publication-status-fixture', enforce: 'pre',
  resolveId(id, importer) {
    if (id === '/status-fixture.ts') return '\0status-fixture'
    if (id === '../publication-api' && importer?.includes('ChannelPublicationStatusDialog.vue')) return '\0status-fixture-api'
    if (id === '../api' && /Channel(?:Login|PublicationStatus)Dialog.vue/.test(importer ?? '')) return '\0status-fixture-login'
  },
  load(id) {
    if (id === '\0status-fixture') return entry
    if (id === '\0status-fixture-api') return api
    if (id === '\0status-fixture-login') return 'let view=' + JSON.stringify(live) + ';export async function readPersonalLogin(){window.__inspectionReads=(window.__inspectionReads||0)+1;view={...view,sequence:view.sequence+1};return view};export async function actPersonalLogin(){view={...view,sequence:view.sequence+1};return view};export async function stopPersonalLogin(){return {...view,state:"closed",frame:null}};export async function startPersonalLogin(){throw Error("Unexpected login")}'
  },
  configureServer(vite) { vite.middlewares.use((request, response, next) => {
    if (request.url !== '/status-fixture') return next()
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end('<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:Arial;margin:0;background:#f5f8fb}button{font:inherit}*{letter-spacing:0}</style></head><body><div id="app"></div><script type="module" src="/status-fixture.ts"></script></body></html>')
  }) },
}, vue()], server: { host: '127.0.0.1', port: 5192, strictPort: true } })
await server.listen()
console.log('UI-only verification: http://127.0.0.1:5192/status-fixture')
const stop = async () => { await server.close(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
