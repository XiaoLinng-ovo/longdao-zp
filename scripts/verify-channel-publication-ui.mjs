import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'

// Isolated in-memory fixture: no database, authentication credentials or platform requests.
const root = resolve(import.meta.dirname, '..')
const require = createRequire(resolve(root, 'web/package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const vue = (await import(pathToFileURL(require.resolve('@vitejs/plugin-vue')).href)).default
const api = `
const enabled=location.pathname==='/publication-execution-check';
const defaults={title:'招聘专员',description:'岗位职责\\n1. 负责招聘需求沟通与岗位发布。\\n2. 跟进候选人面试及录用流程。\\n\\n任职要求\\n具备良好的沟通能力与团队协作能力。',location:'上海市浦东新区',salaryMin:null,salaryMax:null,salaryMonths:13,education:'bachelor',experience:'1_3',employmentType:'full_time',recruitmentType:null,phoneExchangeAssistant:'disabled'};
let drafts=[];
if(enabled){Object.assign(defaults,{salaryMin:8000,salaryMax:12000,recruitmentType:'social_full_time',phoneExchangeAssistant:'requested'});drafts=[{id:'fixture-draft',jobId:'fixture',connectionId:'fixture-account',sourceHash:'a'.repeat(64),content:{...defaults},revision:1,status:'draft',updatedAt:new Date().toISOString()}];}
let execution=null;
window.publicationCalls=[];
export async function getPublicationWorkspace(){return {source:{jobId:'fixture',title:defaults.title,hash:'a'.repeat(64),jdVersion:2,jdConfirmed:true,specConfirmed:true,closed:false,defaults:{...defaults}},drafts:structuredClone(drafts),executions:execution?[structuredClone(execution)]:[],submission:{enabled,reason:enabled?'离线模拟核对，不连接 BOSS，不产生真实发布。':'BOSS 发布执行未启用，当前仅可保存发布草稿，未向平台提交。'}}}
export async function savePublicationDraft(jobId,input){
  window.publicationCalls.push(structuredClone(input));
  const current=drafts.find(item=>item.connectionId===input.connectionId);
  if((current?.revision??0)!==input.expectedRevision)throw Error('草稿版本已变化');
  const result={id:'fixture-draft',jobId,connectionId:input.connectionId,sourceHash:input.expectedSourceHash,content:{...input.content},revision:input.expectedRevision+1,updatedAt:new Date().toISOString(),status:'draft'};
  drafts=[...drafts.filter(item=>item.connectionId!==input.connectionId),result];return structuredClone(result);
}
export async function listPersonalConnections(){return {items:[{id:'fixture-account',label:'招聘测试账号',provider:'boss',status:'session_saved',revision:1,automationEnabled:false}],nextCursor:null}}
const picture=()=>({sessionId:'fixture-session',sequence:1,state:'waiting_login',expiresAt:new Date(Date.now()+600000).toISOString(),frame:{width:1280,height:800,image:'/offline-publication.jpg'}});
export async function startPersonalLogin(){throw Error('Must reuse the publication session');}
export async function readPersonalLogin(){return picture();}
export async function actPersonalLogin(){throw Error('No real desktop actions in mock fixture');}
export async function stopPersonalLogin(){return {...picture(),state:'closed',frame:null};}
export async function startPublicationExecution(jobId,input){if(!enabled||execution)throw Error('Unavailable');window.publicationCalls.push({action:'start',...input});execution={id:'fixture-execution',jobId,connectionId:input.connectionId,draftRevision:input.expectedRevision,sourceHash:input.expectedSourceHash,sessionId:'fixture-session',state:'waiting_login',revision:2,snapshot:null,confirmationDigest:null,confirmationExpiresAt:null,reason:'',updatedAt:new Date().toISOString()};return {execution:structuredClone(execution),login:picture()};}
export async function getPublicationExecution(){return structuredClone(execution);}
export async function actPublicationExecution(jobId,current,action){window.publicationCalls.push({action,revision:current.revision});if(current.revision!==execution.revision)throw Error('Stale');execution.revision++;if(action==='prepare')await new Promise(done=>setTimeout(done,window.publicationDelay??3000));
if(action==='prepare'){if(window.publicationPause){execution.state='needs_attention';execution.reason='平台页面加载超时，自动填报尚未开始，请重试连接';return structuredClone(execution);}execution.state='awaiting_confirmation';execution.confirmationDigest='b'.repeat(64);execution.confirmationExpiresAt=new Date(Date.now()+120000).toISOString();execution.snapshot={identity:{'招聘者':'离线测试账号','公司名称':'离线测试企业'},fields:{'招聘类型':'社招全职','职位名称':defaults.title,'职位描述':defaults.description,'经验':'1-3年','学历':'本科','薪资范围':'8K-12K · 13薪','工作地址':'上海现有地址'},assistant:'enabled',warnings:[]};}
if(action==='confirm'){execution.state='submitted';execution.confirmationDigest=null;execution.reason='离线模拟结果，未向 BOSS 发布';}
if(action==='close'&&['waiting_login','needs_attention','awaiting_confirmation'].includes(execution.state))execution.state='cancelled';return structuredClone(execution);}
`
const server = await createServer({ root: resolve(root, 'web'), configFile: false,
  plugins: [{ name: 'isolated-publication-ui', enforce: 'pre',
    resolveId(id, importer) {
      if (id === '/publication-check-entry.ts') return '\0publication-entry'
      if (importer && /Channel(?:PublicationPage|LoginDialog)\.vue/.test(importer) && ['../api', '../publication-api'].includes(id)) return '\0publication-api'
      if (importer && /Channel(?:PublicationPage|LoginDialog)\.vue/.test(importer) && id === '../../auth/session') return '\0publication-auth'
    },
    load(id) {
      if (id === '\0publication-api') return api
      if (id === '\0publication-auth') return `import {reactive} from 'vue';export const authSession=reactive({sessionId:'fixture',user:{id:'fixture-owner',workspaceId:'fixture-company'}});`
      if (id === '\0publication-entry') return `import {createApp,h} from 'vue';import {createRouter,createMemoryHistory,RouterView} from 'vue-router';
        import Page from '/src/modules/channels/pages/ChannelPublicationPage.vue';
        import '/src/shared/styles/base.css';import '/src/shared/styles/components.css';
        const router=createRouter({history:createMemoryHistory(),routes:[{path:'/jobs/:id/channel-publication',component:Page},{path:'/jobs/:id',component:{template:'<p>岗位详情</p>'}},{path:'/channel-connections',component:{template:'<p>渠道账号</p>'}}]});
        await router.push('/jobs/fixture/channel-publication');await router.isReady();createApp({render:()=>h(RouterView)}).use(router).mount('#app');`
    },
    configureServer(value) {
      value.middlewares.use((request, response, next) => {
        if (request.url === '/offline-publication.jpg') {
          void readFile(resolve(root, 'logs/runtime/publication-execution-check-artifacts/offline-publication.jpg')).then(image => {
            response.setHeader('Content-Type', 'image/jpeg'); response.end(image)
          }, () => { response.statusCode = 404; response.end() }); return
        }
        if (!['/publication-check', '/publication-execution-check'].includes(request.url)) return next()
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.end('<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:white"><div id="app" style="max-width:1200px;margin:auto;padding:24px"></div><script type="module" src="/publication-check-entry.ts"></script></body></html>')
      })
    },
  }, vue()], server: { host: '127.0.0.1', port: 5190, strictPort: true },
})
await server.listen()
console.log('Isolated publication UI: http://127.0.0.1:5190/publication-check (mock API only). Enter stop to close.')
const stop = async () => { await server.close(); process.exit(0) }
process.stdin.setEncoding('utf8')
process.stdin.on('data', value => { if (value.trim() === 'stop') void stop() })
process.on('SIGINT', stop); process.on('SIGTERM', stop)
setTimeout(stop, 15 * 60_000).unref()
