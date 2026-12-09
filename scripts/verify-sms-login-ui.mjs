import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Isolated UI fixture: no API, real phone numbers, or external SMS requests.
const root = resolve(import.meta.dirname, '..')
const require = createRequire(resolve(root, 'web/package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const vue = (await import(pathToFileURL(require.resolve('@vitejs/plugin-vue')).href)).default
const server = await createServer({
  root: resolve(root, 'web'), configFile: false,
  plugins: [{
    name: 'sms-login-fixture',
    resolveId(source) { if (source === '/sms-fixture.ts') return '\0sms-entry' },
    load(id) {
      if (id === '\0sms-entry') return `import {createApp,h,ref} from 'vue';import Page from '/src/modules/channels/components/ChannelGuidedLogin.vue';import '/src/shared/styles/base.css';import '/src/shared/styles/components.css';createApp({setup(){const view=ref({state:'waiting_login',guidedLoginProtocol:1}),busy=ref(false),verifying=ref(false),pending=ref('');const verify=()=>{verifying.value=true;setTimeout(()=>{verifying.value=false;view.value={...view.value,loginFeedback:{state:'needs_attention',reason:'离线测试：未访问真实平台，尚未保存'}}},1500)};const action=a=>{busy.value=true;pending.value=a.kind;setTimeout(()=>{busy.value=false;if(a.kind==='login_mode')view.value={...view.value,loginFeedback:{state:'ready',reason:a.mode==='qr'?'请使用 BOSS App 扫码，完成后确认。':'请输入手机号并确认协议。'}};else if(a.kind==='sms_request')view.value={...view.value,smsFeedback:{state:'awaiting_code',reason:'离线测试：请输入验证码'}};else{view.value={...view.value,smsFeedback:{state:'login_clicked',reason:'离线测试：已提交'}};verify()}},1200)};return()=>h(Page,{view:view.value,busy:busy.value,verifying:verifying.value,pending:pending.value,onAction:action,onVerify:verify})}}).mount('#app')`
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== '/sms-check') return next()
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end('<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><main id="app" style="max-width:1000px;margin:auto;padding:16px"></main><script type="module" src="/sms-fixture.ts"></script></body></html>')
      })
    },
  }, vue()], server: { host: '127.0.0.1', port: 5198, strictPort: true },
})
await server.listen()
console.log('Offline SMS UI: http://127.0.0.1:5198/sms-check. Enter stop to close.')
const stop = async () => { await server.close(); process.exit(0) }
process.stdin.setEncoding('utf8')
process.stdin.on('data', value => { if (value.trim() === 'stop') void stop() })
process.on('SIGINT', stop); process.on('SIGTERM', stop)
setTimeout(stop, 15 * 60_000).unref()
