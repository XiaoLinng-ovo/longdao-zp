import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { launchIsolatedBrowser } from './isolated-browser-launch.mjs'
const root=fileURLToPath(new URL('../',import.meta.url))
assert.ok(process.argv[2],'Supply bundled node_modules containing Playwright')
const runtime=createRequire(join(process.argv[2],'playwright/package.json'))
const web=createRequire(join(root,'web/package.json'))
const {createServer}=web('vite'),{chromium}=runtime('playwright')
const virtual='virtual:role-review-harness',resolved=String.fromCharCode(0)+virtual
const server=await createServer({root:join(root,'web'),server:{host:'127.0.0.1',port:5198,strictPort:false},plugins:[{
 name:'role-review-verification',resolveId(id){if(id===virtual||id===resolved)return resolved},
 load(id){if(id===resolved)return `
  import {createApp,ref,h} from 'vue';
  import Progress from '/src/modules/interviews/components/RoleReviewProgress.vue';
  const progress=ref({phase:'final',refining:2,status:'failed',total:120,completed:86,pending:30,failed:4,uncertain:6,retrying:8});
  createApp({setup(){return ()=>h('main',[h('h1','面试转写'),h(Progress,{progress:progress.value,retrying:false,onRetry(){progress.value={...progress.value,status:'pending',failed:0,pending:34,retrying:12}}}),h('p','原始转写内容')])}}).mount('#app');
 `},configureServer(s){s.middlewares.use('/__role-review',(_req,res)=>{
  res.setHeader('Content-Type','text/html;charset=utf-8');res.end('<!doctype html><html lang="zh"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font-family:Arial,sans-serif;background:#fff;color:#0f172a}main{max-width:1100px;margin:0 auto;padding:20px}h1{font-size:20px}p{font-size:14px}</style><div id="app"></div><script type="module" src="/@id/__x00__'+virtual+'"></script></html>')
 })}}]})
let browser
try{
 await server.listen()
 const url='http://127.0.0.1:'+server.httpServer.address().port+'/__role-review'
 console.log('Local synthetic role UI:',url)
 ;({browser}=await launchIsolatedBrowser(chromium,{headless:true}))
 const page=await browser.newPage(),errors=[];page.on('pageerror',error=>{errors.push(error.message);console.error('Browser error:',error.message)})
 page.on('console',message=>{if(message.type()==='error')console.error('Browser console:',message.text())})
 const output=join(root,'tmp/role-review-ui');await mkdir(output,{recursive:true})
 for(const width of [1440,390]){
  await page.setViewportSize({width,height:900});await page.goto(url)
  try { await page.getByRole('button',{name:'重试失败片段'}).waitFor({timeout:15000}) }
  catch(error){await page.screenshot({path:join(output,'error.png')});console.error((await page.locator('body').innerText()).slice(0,2000));throw error}
  assert.equal(await page.locator('vite-error-overlay').count(),0)
  await page.getByText('最终角色识别',{exact:true}).waitFor()
  await page.getByText('尾部补判 2 段',{exact:true}).waitFor()
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
  await page.screenshot({path:join(output,'role-review-'+width+'.png')})
  const boxes=await page.locator('.role-review-progress > *').evaluateAll(nodes=>nodes.map(node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom}}))
  for(let i=0;i<boxes.length;i++)for(let j=i+1;j<boxes.length;j++)assert.ok(!(Math.min(boxes[i].right,boxes[j].right)-Math.max(boxes[i].left,boxes[j].left)>1&&Math.min(boxes[i].bottom,boxes[j].bottom)-Math.max(boxes[i].top,boxes[j].top)>1),'progress controls must not overlap')
  await page.getByRole('button',{name:'重试失败片段'}).click()
  await page.getByText('待处理 34 段',{exact:true}).waitFor()
  assert.equal(await page.getByRole('button',{name:'重试失败片段'}).count(),0)
 }
 assert.deepEqual(errors,[])
 console.log(JSON.stringify({passed:true,viewports:[1440,390],errors,screenshots:output},null,2))
}finally{await browser?.close();await server.close()}
