import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { assertReleaseCapacity, releaseFiles, retainPreviousWebAssets, verifyRelease } from './runtime-release.mjs'
import { verifyReleaseOriginPolicy } from './runtime-origin-check.mjs'

// Build only the login delta over the sealed production baseline, not the dirty workspace.
const root = resolve(import.meta.dirname, '..')
const active = JSON.parse(await readFile(join(root, 'logs/runtime/active-release.json'), 'utf8'))
const baseline = await verifyRelease(active.directory)
const destination = resolve(root, 'logs/runtime/releases', 'guided-login-20261209-r3')
await assertReleaseCapacity(destination)
await mkdir(destination)
await cp(active.directory, destination, { recursive: true, force: false,
  filter: async file => relative(active.directory, file) !== 'release-manifest.json' && !(await lstat(file)).isSymbolicLink() })
for (const link of baseline.files.filter(file => file.link)) {
  const source = join(active.directory, link.path)
  const target = resolve(dirname(source), link.link)
  const child = relative(active.directory, target)
  if (child.startsWith('..') || isAbsolute(child)) throw Error('RELEASE_LINK_OUTSIDE_BASELINE')
  const output = join(destination, link.path)
  await mkdir(dirname(output), { recursive: true })
  await symlink(join(destination, child), output, (await stat(target)).isDirectory() ? 'junction' : 'file')
}
// The executor already runs these lifecycle fixes in a separate sealed release.
const executorBaseline = join(root, 'logs/runtime/releases/login-cleanup-20261207-r1')
await verifyRelease(executorBaseline)
for (const name of ['login-child.ts', 'desktop-broker.ts']) {
  const file = 'apps/api/src/integrations/channels/automation/' + name
  await cp(join(executorBaseline, file), join(destination, file))
}
for (const file of [
  'packages/contracts/src/channel-automation.ts',
  'apps/api/src/integrations/channels/automation/desktop-login-child.ts',
  'apps/api/src/integrations/channels/automation/login-service.ts',
  'web/src/modules/channels/components/ChannelLoginDialog.vue',
  'web/src/modules/channels/components/ChannelGuidedLogin.vue',
  'web/src/modules/channels/components/ChannelSmsLogin.vue',
  'web/src/modules/channels/pages/ChannelConnectionsPage.vue',
]) await cp(join(root, file), join(destination, file))
const run = args => new Promise((yes, no) => {
  const child = spawn(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args], { cwd: destination, windowsHide: true, stdio: 'inherit' })
  child.once('error', no)
  child.once('exit', code => code === 0 ? yes() : no(Error('Candidate build failed; active release unchanged')))
})
await run(['--prefix', 'packages/contracts', 'run', 'build'])
await run(['--prefix', 'apps/api', 'run', 'build:production'])
await run(['--prefix', 'web', 'run', 'build'])
await verifyReleaseOriginPolicy(destination)
await retainPreviousWebAssets(destination, active.directory)
const files = await releaseFiles(destination)
const manifest = { format: 1, id: 'guided-login-20261209-r3', createdAt: new Date().toISOString(), node: process.version,
  manager: 'pm2@7.1.2', sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'), files }
await writeFile(join(destination, 'release-manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' })
console.log(JSON.stringify({ directory: destination, files: files.length, sha256: manifest.sha256 }))
