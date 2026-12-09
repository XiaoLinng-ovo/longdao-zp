import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'

// Isolated UI fixture. Changes stay in memory; no real API or database is used.
const root = resolve(import.meta.dirname, '..')
const require = createRequire(resolve(root, 'web/package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const vue = (await import(pathToFileURL(require.resolve('@vitejs/plugin-vue')).href)).default
const settings = {}
for (const name of ['0128_database_runtime_defaults.sql', '0129_auth_runtime_policy.sql', '0130_payment_runtime_policy.sql']) {
  const sql = await readFile(resolve(root, 'db/migrations', name), 'utf8')
  for (const match of sql.matchAll(/\('(runtime\.[^']+)', '([^']*)'::jsonb\)/g)) settings[match[1]] = JSON.parse(match[2])
}
const server = await createServer({
  root: resolve(root, 'web'), configFile: false,
  plugins: [{
    name: 'system-settings-fixture',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === '/settings-fixture.ts') return '\0settings-entry'
      if (source === '../api' && importer?.endsWith('SystemRuntimeSettings.vue')) return '\0settings-api'
    },
    load(id) {
      if (id === '\0settings-api') return `let settings=${JSON.stringify(settings)};window.settingsCalls=[];export async function updateAdminSettings(patch){window.settingsCalls.push(structuredClone(patch));settings={...settings,...patch};return structuredClone(settings)}`
      if (id === '\0settings-entry') return `import {createApp,h,ref} from 'vue';import Page from '/src/modules/administration/components/SystemRuntimeSettings.vue';import '/src/shared/styles/base.css';import '/src/shared/styles/components.css';createApp({setup(){const settings=ref(${JSON.stringify(settings)});return()=>h(Page,{settings:settings.value,onSaved:value=>settings.value=value})}}).mount('#app')`
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== '/settings-check') return next()
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end('<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><main id="app" style="max-width:1360px;margin:auto;padding:24px"></main><script type="module" src="/settings-fixture.ts"></script></body></html>')
      })
    },
  }, vue()], server: { host: '127.0.0.1', port: 5193, strictPort: true },
})
await server.listen()
console.log('Isolated settings UI: http://127.0.0.1:5193/settings-check (mock API only). Enter stop to close.')
const stop = async () => { await server.close(); process.exit(0) }
process.stdin.setEncoding('utf8')
process.stdin.on('data', value => { if (value.trim() === 'stop') void stop() })
process.on('SIGINT', stop); process.on('SIGTERM', stop)
setTimeout(stop, 15 * 60_000).unref()
