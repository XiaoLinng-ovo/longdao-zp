import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { launchIsolatedBrowser } from './isolated-browser-launch.mjs'
const root=fileURLToPath(new URL('../',import.meta.url))
assert.ok(process.argv[2],'Supply the bundled node_modules directory containing Playwright')
const runtime=createRequire(join(process.argv[2],'playwright/package.json'))
const web=createRequire(join(root,'web/package.json'))
const { createServer }=web('vite')
const { chromium }=runtime('playwright')
const harness='virtual:summary-recovery-harness', resolved='\0'+harness
const server=await createServer({root:join(root,'web'),server:{host:'127.0.0.1',port:0,strictPort:false},plugins:[{
 name:'summary-recovery-local-verification',
 resolveId(id){if(id===harness || id===resolved)return resolved},
 load(id){if(id===resolved)return `
 import {createApp} from 'vue';
 import Recovery from '/src/modules/interviews/components/InterviewSummaryRecovery.vue';
 import {authSession} from '/src/modules/auth/session.ts';
 import {setWorkspaceContext} from '/src/shared/api/workspace-context.ts';
 setWorkspaceContext('org','synthetic');
 import '/src/shared/styles/base.css';
 import '/src/shared/styles/components.css';
 authSession.user={id:'synthetic',name:'隔离验证',email:'test@example.invalid',role:'recruiter',departmentId:'d',workspaceId:'org'};
 authSession.workspaces=[{id:'org',name:'隔离企业',kind:'test',status:'active',role:'owner',createdAt:''}];
 createApp(Recovery).mount('#app');
 `},
 configureServer(s){s.middlewares.use('/__summary-recovery',(_req,res)=>{
  res.setHeader('Content-Type','text/html;charset=utf-8');res.end('<!doctype html><html lang="zh"><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="app"></div><script type="module" src="/@id/__x00__'+harness+'"></script></body></html>')
 })},
}]})
let browser
try {
 await server.listen()
 const port=server.httpServer.address().port, origin='http://127.0.0.1:'+port
 console.log('Local synthetic UI verification:',origin+'/__summary-recovery')
 ;({browser}=await launchIsolatedBrowser(chromium,{...(process.argv[3] ? {executablePath:process.argv[3]} : {}),headless:true}))
 const page=await browser.newPage()
 const errors=[];page.on('pageerror',e=>errors.push(e.message))
 const requests=[]
 let batch={id:'synthetic-batch',state:'preview',items:Array.from({length:12},(_,i)=>({sessionId:'session-'+i,interviewId:'interview-'+i,interviewNo:'IV-TEST-'+i,title:'合成面试记录',revision:1,state:'waiting'}))}
 let exists=false
 await page.route('**/api/v1/**',async route=>{
  const request=route.request(),path=new URL(request.url()).pathname;requests.push({path,method:request.method(),body:request.method()==='POST'?request.postDataJSON():undefined})
  let data=[]
  if(path==='/api/v1/interviews/summary-recovery/batches'){
   if(request.method()==='POST'){exists=true;batch={...batch,filters:request.postDataJSON()};data=batch}else data=exists?[batch]:[]
  }else if(path.endsWith('/confirm')){batch={...batch,state:'running'};data=batch}
  else if(path.endsWith('/pause')){batch={...batch,state:'paused'};data=batch}
  else if(path.endsWith('/resume')){batch={...batch,state:'running'};data=batch}
  if(path==='/api/v1/interviews/summary-recovery/diagnostics') data={configuration:{available:true,code:'CONFIGURED',message:'本地配置检查通过，尚未验证模型连通性和余额',checkedAt:new Date().toISOString(),remoteVerified:false},windowDays:30,sessionLimit:1000,sessions:[],stages:[{source:'final',phase:'classification',stages:12,attempts:14,failures:2,cacheHits:8,totalDurationMs:1200,lastAttemptP50Ms:100,lastAttemptP95Ms:200}]}
  if(path==='/api/v1/auth/csrf') data={token:'synthetic-csrf'}
  await route.fulfill({json:{ok:true,data,requestId:'synthetic-ui-verification'}})
 })
 await page.goto(origin+'/__summary-recovery')
 await page.getByRole('button',{name:'历史评分补跑',exact:true}).click()
 await page.getByLabel('开始日期（北京时间）').fill('2026-11-01')
 await page.getByLabel('结束日期（北京时间）').fill('2026-11-30')
 await page.getByLabel('失败原因').selectOption('connection')
 await page.getByRole('button',{name:'预览失败清单',exact:true}).click()
 await page.getByRole('button',{name:'确认补跑',exact:true}).waitFor()
 assert.equal(requests.filter(r=>r.path.endsWith('/confirm')).length,0)
 assert.deepEqual(requests.find(r=>r.path.endsWith('/batches')&&r.method==='POST').body,{from:'2026-10-31T16:00:00.000Z',to:'2026-11-30T16:00:00.000Z',failure:'connection'})
 const output=join(root,'tmp/summary-recovery-ui');await mkdir(output,{recursive:true})
 for(const viewport of [{width:1440,height:900},{width:390,height:844}]){
  await page.setViewportSize(viewport)
  await page.screenshot({path:join(output,'recovery-'+viewport.width+'.png')})
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  const dialog=await page.getByRole('dialog').boundingBox()
  assert.ok(dialog.x>=0 && dialog.x+dialog.width<=viewport.width)
 }
 await page.getByRole('button',{name:'确认补跑',exact:true}).click()
 await page.getByRole('button',{name:'暂停后续提交',exact:true}).click()
 await page.getByRole('button',{name:'继续',exact:true}).click()
 assert.deepEqual(requests.filter(r=>/\/(confirm|pause|resume)$/.test(r.path)).map(r=>r.path.split('/').at(-1)),['confirm','pause','resume'])
 assert.equal(await page.locator('vite-error-overlay').count(),0)
 assert.deepEqual(errors,[])
 console.log(JSON.stringify({passed:true,viewports:['1440x900','390x844'],flow:['preview','confirm','pause','resume'],errors,screenshots:output},null,2))
}finally{await browser?.close();await server.close()}
