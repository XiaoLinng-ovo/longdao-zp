import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { assertReleaseCapacity, releaseFiles, retainPreviousWebAssets, verifyRelease } from './runtime-release.mjs'
import { verifyReleaseOriginPolicy } from './runtime-origin-check.mjs'

const root = resolve(import.meta.dirname, '..')
const active = JSON.parse(await readFile(join(root, 'logs/runtime/active-release.json'), 'utf8'))
const baseline = await verifyRelease(active.directory)
const id = 'channel-login-state-fix-20261209-r2'
const destination = join(root, 'logs/runtime/releases', id)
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
for (const name of ['desktop-errors.ts', 'desktop-broker.ts', 'desktop-login-child.ts',
  'remote-login-child.ts', 'login-service.ts', 'login-store.ts', 'publication-execution-service.ts']) {
  const file = 'apps/api/src/integrations/channels/automation/' + name
  await cp(join(root, file), join(destination, file))
}
const component = 'web/src/modules/channels/components/ChannelLoginDialog.vue'
await cp(join(root, component), join(destination, component))
const run = args => new Promise((yes, no) => {
  const child = spawn(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args],
    { cwd: destination, windowsHide: true, stdio: 'inherit' })
  child.once('error', no)
  child.once('exit', code => code === 0 ? yes() : no(Error('Candidate build failed; active release unchanged')))
})
await run(['--prefix', 'apps/api', 'run', 'build:production'])
await run(['--prefix', 'web', 'run', 'build'])
await verifyReleaseOriginPolicy(destination)
await retainPreviousWebAssets(destination, active.directory)
const files = await releaseFiles(destination)
const manifest = { format: 1, id, createdAt: new Date().toISOString(), node: process.version,
  manager: 'pm2@7.1.2', sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'), files }
await writeFile(join(destination, 'release-manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' })
console.log(JSON.stringify({ directory: destination, files: files.length, sha256: manifest.sha256 }))
