import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { control } from './runtime-control.mjs'
import { readRuntimeConfig, validateManagedConfig } from './runtime-config.mjs'
import { requireFreePorts } from './runtime-probes.mjs'
import { ensureSourceServices } from './source-services.mjs'

const root = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)

function run(command, args, env) {
  return new Promise((yes, no) => {
    // cmd.exe is needed for the pnpm shim; the command and all arguments are fixed below.
    const windows = process.platform === 'win32'
    const child = spawn(windows ? join(env.SystemRoot || env.SYSTEMROOT || 'C:/Windows', 'System32', 'cmd.exe') : command,
      windows ? ['/d', '/s', '/c', [command, ...args].join(' ')] : args,
      { cwd: root, env, stdio: 'inherit', windowsHide: true })
    child.once('error', no)
    child.once('exit', code => code === 0 ? yes() : no(new Error(`SOURCE_BUILD_FAILED: ${args.at(-2) || args.at(-1)}`)))
  })
}

export async function buildSource({ env = process.env, runCommand = run } = {}) {
  const buildEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|APPDATA|LOCALAPPDATA|USERPROFILE|HOME|PATHEXT|SYSTEMDRIVE|NUMBER_OF_PROCESSORS)$/iu.test(key)))
  const builds = [
    ['--filter', '@smartrecruit-pro/contracts', 'build'],
    ['--filter', '@smartrecruit-pro/object-storage', 'build'],
    ['--filter', '@smartrecruit-pro/resume-intelligence', 'build'],
    ['--filter', '@smartrecruit-pro/enterprise-ai', 'build'],
    ['--filter', '@smartrecruit-pro/api', 'build:production'],
    ['--filter', '@smartrecruit-pro/worker', 'build:production'],
    ['--dir', 'web', 'build'],
  ]
  for (const args of builds) {
    console.log(`Building source: ${args.at(-2)} ${args.at(-1)}`)
    await runCommand(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', args, buildEnv)
  }
}

export async function startSourceRuntime({ args = [] } = {}) {
  const env = { ...process.env }
  const config = readRuntimeConfig(root, env)
  if (args.includes('--dry-run')) return control('doctor', { args: ['--source', ...args], env })
  try { require.resolve('pm2') }
  catch { throw new Error('SOURCE_DEPENDENCIES: Run pnpm install --frozen-lockfile before starting the source runtime.') }
  validateManagedConfig(config.env)
  const state = resolve(env.RUNTIME_HOME || join(root, 'logs/runtime'))
  mkdirSync(state, { recursive: true })
  const lockPath = join(state, 'source-start.lock')
  let lock
  try { lock = openSync(lockPath, 'wx', 0o600) }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('SOURCE_LOCK: Another source start or a stale source-start.lock exists; verify its owner before removing.')
    throw error
  }
  try {
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
    const current = await control('status', { env })
    if (!current.managed && current.endpointsReady) throw new Error('PORT_CONFLICT: Application endpoints are responding outside the managed runtime; refusing to take over those listeners.')
    if (current.ready && current.release === 'source' && !args.includes('--rebuild')) {
      const result = await control('start', { args: ['--source'], env })
      return { ...result, mode: 'source', services: result.ready ? await ensureSourceServices(root, config.env) : [], url: `http://127.0.0.1:${config.ports.web}` }
    }
    const sourceActive = current.release === 'source' && current.processes?.some(item => item.pid > 0 || item.status === 'waiting restart')
    // A clean checkout has no compiled API for doctor. Build before preflight unless
    // the running instance itself uses the checkout's build outputs.
    if (!sourceActive) await buildSource({ env })
    const preflight = await control('doctor', { args: ['--source'], env })
    if (!preflight.ready) return preflight
    await control('stop', { env })
    await requireFreePorts(config.ports)
    if (sourceActive) await buildSource({ env })
    const services = await ensureSourceServices(root, config.env)
    const result = await control('start', { args: ['--source'], env })
    return { ...result, mode: 'source', directory: root, services }
  } finally {
    closeSync(lock)
    unlinkSync(lockPath)
  }
}
