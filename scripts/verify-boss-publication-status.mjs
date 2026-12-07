// Operator-only diagnosis: restore the selected account and open job management, never a publish form.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { readRuntimeConfig } from './runtime-config.mjs'

const [organizationId, ownerUserId, connectionId, screenshotPath, mode, title] = process.argv.slice(2)
assert([6, 8].includes(process.argv.length))
if (mode) { assert.equal(mode, '--protocol'); assert(title?.trim()) }
for (const id of [organizationId, ownerUserId, connectionId]) assert.match(id ?? '', /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
const root = process.cwd(), env = readRuntimeConfig(root).env
Object.assign(process.env, env)
const active = JSON.parse(await readFile(join(root, 'logs/runtime/active-release.json'), 'utf8'))
const load = path => import(pathToFileURL(join(active.directory, 'apps/api/dist/src', path + '.js')).href)
const { loadDatabaseConfig } = await load('db/config')
const { createConfiguredChannelLogin } = await load('integrations/channels/automation/login-service')
const { organizationSchemaName } = await load('db/tenant-context')
const { target, ...config } = loadDatabaseConfig(env)
const { Pool } = createRequire(join(active.directory, 'apps/api/package.json'))('pg')
const pool = new Pool({ ...config, max: 2 })
const scope = { organizationId, ownerUserId, connectionId, provider: 'boss' }
const service = createConfiguredChannelLogin(pool, true)
assert(service)
let sessionId
try {
  const schema = organizationSchemaName(organizationId)
  const connection = (await pool.query('SELECT revision, credential_envelope IS NOT NULL AS saved FROM ' + schema
    + '.channel_browser_connections WHERE id=$1 AND owner_user_id=$2 AND organization_id=$3', [connectionId, ownerUserId, organizationId])).rows[0]
  assert(connection?.saved, 'A saved account session is required')
  const initial = await service.start(scope, connection.revision)
  sessionId = initial.sessionId
  if (mode === '--protocol') {
    const result = await service.publication(scope, sessionId, { kind: 'inspect', title })
    console.log(JSON.stringify({ result, realSubmit: false }))
    const view = await service.read(scope, sessionId)
    if (view.frame) await writeFile(screenshotPath, Buffer.from(view.frame.image.split(',')[1], 'base64'))
  } else {
  await delay(10000)
  const probe = String.raw`
import glob, os, json, time
for path in glob.glob('/proc/[0-9]*/cmdline'):
    try:
        raw = open(path, 'rb').read()
        args = raw.split(bytes([0]))
        if len(args) > 2 and args[0].endswith(b'python3') and args[1:3] == [b'-m', b'desktop_agent.main']:
            values = open(path.replace('cmdline', 'environ'), 'rb').read().split(bytes([0]))
            for value in values:
                if b'=' in value:
                    key, val = value.split(b'=', 1)
                    if key.decode() in ('DISPLAY','DBUS_SESSION_BUS_ADDRESS','XAUTHORITY'): os.environ[key.decode()] = val.decode()
            break
    except OSError: pass
from desktop_agent.accessibility import BossAccessibility, clean, enable_accessibility
enable_accessibility()
import pyatspi
apps = [app for app in pyatspi.Registry.getDesktop(0) if app]
if len(apps) != 1: raise RuntimeError('Browser application is not unique')
ui = BossAccessibility(apps[0].get_process_id())
from desktop_agent.linux_backend import LinuxDesktop
from types import SimpleNamespace
from Xlib import display
backend = LinuxDesktop.__new__(LinuxDesktop)
backend.closed = False
backend.browser = SimpleNamespace(pid=ui.pid, poll=lambda: None)
backend.display = display.Display()
ui.paste_text = backend.paste_text
ui.assert_origin()
if ui.has_verification():
    print(json.dumps({'stage':'login_required'}, ensure_ascii=False))
else:
    ui.click(ui.wait_control(('职位管理',), ('link','push button','menu item')))
    deadline = time.monotonic() + 35
    while True:
        try:
            nodes = ui.nodes()
            ready = any(clean(n.name) in ('发布职位','发布岗位','开放中','全部职位') for n in nodes)
            if ready or time.monotonic() >= deadline: break
        except Exception:
            if time.monotonic() >= deadline: raise
        time.sleep(2)
    controls = [{'role':n.getRoleName(),'name':clean(n.name)[:100],'attrs':n.getAttributes()} for n in nodes if n.getRoleName() in ('link','push button','entry','page tab')]
    search = ui.wait_control(('搜索职位名称',), ('entry',), timeout=30)
    if not search.queryComponent().grabFocus(): raise RuntimeError('Search cannot be focused')
    ui.fill('搜索职位名称', 'JAVA工程师')
    from Xlib import display, X, XK
    x = display.Display()
    key = x.keysym_to_keycode(XK.string_to_keysym('Return'))
    x.xtest_fake_input(X.KeyPress, key)
    x.xtest_fake_input(X.KeyRelease, key)
    x.sync()
    time.sleep(8)
    nodes = ui.nodes()
    matches = []
    for n in nodes:
        if clean(n.name) == 'JAVA工程师':
            parents = []; p = n
            for _ in range(4):
                if p is None: break
                parents.append({'role':p.getRoleName(),'attrs':p.getAttributes(),'items':[{'role':x.getRoleName(),'name':clean(x.name)[:500]} for x in ui.walk(p) if clean(x.name)][:100]})
                p = p.parent
            matches.append(parents)
    labels = [clean(n.name) for n in nodes if n.getRoleName() == 'static' and clean(n.name) and len(clean(n.name)) < 100]
    print(json.dumps({'stage':'job_management','controls':controls[:100],'labels':labels[:120],'titleMatches':matches[:10]}, ensure_ascii=False))
`
  const result = await promisify(execFile)('D:/docker/resources/bin/docker.exe', ['exec', 'smartrecruit-channel-' + sessionId, 'python3', '-c', probe],
    { windowsHide: true, timeout: 65000, maxBuffer: 2 * 1024 * 1024 })
  console.log(result.stdout.trim())
  const view = await service.read(scope, sessionId)
  if (view.frame) { await writeFile(screenshotPath, Buffer.from(view.frame.image.split(',')[1], 'base64')); console.log(JSON.stringify({ screenshotPath, realSubmit: false })) }
  }
} catch (error) {
  console.error(JSON.stringify({ failed: true, code: error.code ?? error.message, diagnostic: error.stderr?.slice(-2500), realSubmit: false }))
  if (mode && sessionId) {
    try {
      const log = await promisify(execFile)('D:/docker/resources/bin/docker.exe', ['logs', '--tail', '15', 'smartrecruit-channel-' + sessionId], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
      console.log(log.stdout.split('\n').filter(line => line.length < 1500).join('\n')); console.log(log.stderr.slice(-1500))
    } catch {}
  }
  if (sessionId) {
    try { const view = await service.read(scope, sessionId); if (view.frame) await writeFile(screenshotPath, Buffer.from(view.frame.image.split(',')[1], 'base64')) } catch {}
  }
  process.exitCode = 1
} finally {
  try { if (sessionId) console.log(JSON.stringify({ cleanupState: (await service.stop(scope, sessionId)).state })); await service.close() }
  finally { await pool.end() }
}
