import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Isolated UI fixture: never connects to a database or a recruitment platform.
const root = resolve(import.meta.dirname, '..')
const require = createRequire(resolve(root, 'web/package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const vue = (await import(pathToFileURL(require.resolve('@vitejs/plugin-vue')).href)).default
const api = "\nconst definitions = [['boss','BOSS直聘','BOSS'],['liepin','猎聘','LIEPIN'],['51job','前程无忧','51JOB']];\nconst read = () => JSON.parse(localStorage.getItem('channel-ui-settings') || '{}');\nexport async function getChannelSettings() {\n  const saved = read();\n  return Object.fromEntries(definitions.map(([id,name,prefix]) => [id,{id,name,enabled:saved[id] === true,\n    fields:[{key:'CHANNEL_'+prefix+'_ENABLED',connectionKey:'enabled'}]}]));\n}\nexport async function updateChannelSettings(patch) {\n  const saved = read();\n  for (const [id,,prefix] of definitions) saved[id] = patch['CHANNEL_'+prefix+'_ENABLED'] === 'true';\n  localStorage.setItem('channel-ui-settings',JSON.stringify(saved));\n  return getChannelSettings();\n}\nexport async function getConnectionCapabilities() {return {managementEnabled:true,loginEnabled:false,\n  publishingEnabled:false,messagingEnabled:false,providers:definitions.filter(([id])=>read()[id]).map(([id])=>id)}}\nconst items = () => JSON.parse(localStorage.getItem('channel-ui-connections') || '[]');\nexport async function listPersonalConnections() {return {items:items(),nextCursor:null}}\nexport async function createPersonalConnection(label,provider) {\n  if (!read()[provider]) throw Error('Channel disabled');\n  const record={id:crypto.randomUUID(),provider,label,status:'login_required',revision:1,automationEnabled:false};\n  localStorage.setItem('channel-ui-connections',JSON.stringify([...items(),record])); return record;\n}\nexport async function renamePersonalConnection() {throw Error('Not used by this fixture')}\nexport async function setPersonalConnectionEnabled() {throw Error('Not used by this fixture')}\nexport async function startPersonalLogin() {throw Error('Login is disabled')}\nexport async function readPersonalLogin() {throw Error('Login is disabled')}\nexport async function actPersonalLogin() {throw Error('Login is disabled')}\nexport async function stopPersonalLogin() {throw Error('Login is disabled')}\n"
const entry = "import {createApp} from 'vue';\nimport Admin from '/src/modules/administration/components/ChannelIntegrationSettings.vue';\nimport Connections from '/src/modules/channels/pages/ChannelConnectionsPage.vue';\nimport {authSession} from '/src/modules/auth/session';\nObject.assign(authSession,{sessionId:'isolated',user:{id:'ui-user',workspaceId:'ui-workspace'}});\ncreateApp(location.pathname.endsWith('/admin') ? Admin : Connections).mount('#app');"
const server = await createServer({root:resolve(root,'web'),configFile:false,
  plugins:[{name:'isolated-channel-management',enforce:'pre',
    resolveId(id,importer) {
      if(id==='/channel-ui-entry.ts') return '\0channel-ui-entry';
      if(id==='../api' && (importer?.includes('ChannelIntegrationSettings.vue') || importer?.includes('ChannelConnectionsPage.vue') || importer?.includes('ChannelLoginDialog.vue'))) return '\0channel-ui-api';
    },
    load(id) {if(id==='\0channel-ui-entry') return entry;if(id==='\0channel-ui-api') return api},
    configureServer(value) {value.middlewares.use((request,response,next)=>{
      if(!request.url?.startsWith('/channel-ui/')) return next();
      response.setHeader('Content-Type','text/html');
      response.end('<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:Arial;margin:0;color:#253143;background:#f5f8fb}#app{padding:24px;--border:#dde4ec}.btn{padding:8px 12px;border:1px solid #dde4ec;border-radius:6px;background:white;color:#253143;cursor:pointer}.btn-primary{background:#3478ed;color:white}.btn:disabled{opacity:.5}button,input,select{font:inherit}.section-title{font-size:16px}</style></head><body><div id="app"></div><script type="module" src="/channel-ui-entry.ts"></script></body></html>');
    })},
  },vue()],server:{host:'127.0.0.1',port:5191,strictPort:true}})
await server.listen()
console.log('Isolated channel UI: http://127.0.0.1:5191/channel-ui/admin and /channel-ui/connections')
const stop = async()=>{await server.close();process.exit(0)}
process.on('SIGINT',stop)
process.on('SIGTERM',stop)
