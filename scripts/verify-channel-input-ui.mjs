import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Isolated UI fixture: never reads credentials, connects to a database or sends platform input.
const root = resolve(import.meta.dirname, '..')
const require = createRequire(resolve(root, 'web/package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const vue = (await import(pathToFileURL(require.resolve('@vitejs/plugin-vue')).href)).default
const imagePath = process.argv[2]
if (!imagePath) throw new Error('Pass an existing non-sensitive login screenshot for the UI fixture')
const image = 'data:image/jpeg;base64,' + (await readFile(resolve(imagePath))).toString('base64')
const api = `
let sequence = 1;
window.channelCalls = [];
window.channelReads = 0;
const view = () => ({sessionId:'ui-only',state:'waiting_login',sequence,
  expiresAt:new Date(Date.now()+600000).toISOString(),frame:{image:${JSON.stringify(image)},width:1280,height:800}});
export async function startPersonalLogin(){return view()}
export async function readPersonalLogin(){
  window.channelReads++;
  window.channelPollPending = true;
  await new Promise(resolve=>setTimeout(resolve,Number(window.channelPollDelayMs)||0));
  sequence++;window.channelPollPending = false;return view();
}
export async function actPersonalLogin(id,session,expected,action){
  if(expected!==sequence)throw Error('stale');
  window.channelCalls.push(action);
  await new Promise(resolve=>setTimeout(resolve,200));
  sequence++;return action.kind==='save_session'?{...view(),state:'saved',frame:null}:view();
}
export async function stopPersonalLogin(){return {...view(),state:'closed',frame:null}}
`
const server = await createServer({ root: resolve(root, 'web'), configFile: false,
  plugins: [{ name: 'isolated-channel-input-ui', enforce: 'pre',
    resolveId(id, importer) {
      if (id === '/ui-check-entry.ts') return '\0ui-entry'
      if (importer?.includes('ChannelLoginDialog.vue') && id === '../api') return '\0ui-api'
    },
    load(id) {
      if (id === '\0ui-api') return api
      if (id === '\0ui-entry') return `import {createApp} from 'vue';
        import Dialog from '/src/modules/channels/components/ChannelLoginDialog.vue';
        createApp(Dialog,{connection:{id:'ui-only',label:'Isolated UI verification',revision:1}}).mount('#app');`
    },
    configureServer(value) {
      value.middlewares.use((request, response, next) => {
        if (request.url !== '/ui-check') return next()
        response.setHeader('Content-Type', 'text/html')
        response.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="font-family:Arial;margin:0"><div id="app"></div><script type="module" src="/ui-check-entry.ts"></script></body></html>')
      })
    },
  }, vue()], server: { host: '127.0.0.1', port: 5189, strictPort: true },
})
await server.listen()
console.log('Isolated UI fixture: http://127.0.0.1:5189/ui-check (mock API only). Enter stop to close.')
const stop = async () => { await server.close(); process.exit(0) }
process.stdin.setEncoding('utf8')
process.stdin.on('data', value => { if (value.trim() === 'stop') void stop() })
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
setTimeout(stop, 15 * 60_000).unref()
