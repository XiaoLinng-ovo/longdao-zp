import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { assertReleaseCapacity, releaseFiles, retainPreviousWebAssets, verifyRelease } from './runtime-release.mjs'
import { verifyReleaseOriginPolicy } from './runtime-origin-check.mjs'

const root = resolve(import.meta.dirname, '..')
const active = JSON.parse(await readFile(join(root, 'logs/runtime/active-release.json'), 'utf8'))
const baseline = await verifyRelease(active.directory)
const id = process.argv[2] || 'channel-guided-login-flow-20261210-r1'
if (!/^[a-zA-Z0-9_.-]+$/.test(id)) throw Error('INVALID_RELEASE_ID')
const destination = join(root, 'logs/runtime/releases', id)
const loginOnly = process.argv.includes('--login-only')
const republish = process.argv.includes('--republish')
if (loginOnly && republish) throw Error('INCOMPATIBLE_RELEASE_OPTIONS')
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
  'remote-login-child.ts', 'login-service.ts', 'login-store.ts', ...(loginOnly ? [] : ['publication-execution-service.ts']),
  ...(republish ? ['publication-execution-store.ts'] : [])]) {
  const file = 'apps/api/src/integrations/channels/automation/' + name
  await cp(join(root, file), join(destination, file))
}
for (const file of ['web/src/modules/channels/components/ChannelLoginDialog.vue',
  'web/src/modules/channels/components/ChannelPublicationStatusDialog.vue',
  'web/src/modules/jobs/pages/JobDetailPage.vue',
  'web/src/modules/channels/components/ChannelGuidedLogin.vue', 'packages/contracts/src/channel-automation.ts',
  'scripts/runtime-control.mjs', ...(republish ? [
    'web/src/modules/channels/pages/ChannelPublicationPage.vue',
    'web/src/modules/channels/publication-api.ts',
    'packages/contracts/src/channel-publication.ts',
    'apps/api/src/recruiting/repositories/types.ts',
    'packages/database-readiness/structure-contract.json',
    'db/migrations/0131_channel_publication_republish.sql',
  ] : [])]) {
  await cp(join(root, file), join(destination, file))
}
const run = args => new Promise((yes, no) => {
  const child = spawn(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args],
    { cwd: destination, windowsHide: true, stdio: 'inherit' })
  child.once('error', no)
  child.once('exit', code => code === 0 ? yes() : no(Error('Candidate build failed; active release unchanged')))
})
if (republish) {
  // Keep the deployed migration scope; do not include unrelated data migrations.
  const contractFile = join(destination, 'packages/database-readiness/structure-contract.json')
  const contract = JSON.parse(await readFile(contractFile, 'utf8'))
  const names = (await readdir(join(destination, 'db/migrations'))).filter(name => /^\d+_.*\.sql$/u.test(name)).sort()
  const signatures = new Map(contract.migrations.map(file => [file.name, file]))
  contract.migrations = await Promise.all(names.map(async name => {
    const signature = signatures.get(name)
    const sha256 = createHash('sha256').update(await readFile(join(destination, 'db/migrations', name))).digest('hex')
    if (!signature || signature.sha256 !== sha256) throw Error('CANDIDATE_MIGRATION_CONTRACT_MISMATCH: ' + name)
    return signature
  }))
  await writeFile(contractFile, JSON.stringify(contract, null, 2) + '\n')
}
await run(['--prefix', 'packages/contracts', 'run', 'build'])
await run(['--prefix', 'apps/api', 'run', 'build:production'])
await run(['--prefix', 'web', 'run', 'build'])
await verifyReleaseOriginPolicy(destination)
await retainPreviousWebAssets(destination, active.directory)
const files = await releaseFiles(destination)
const manifest = { format: 1, id, createdAt: new Date().toISOString(), node: process.version,
  manager: 'pm2@7.1.2', sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'), files }
await writeFile(join(destination, 'release-manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' })
console.log(JSON.stringify({ directory: destination, files: files.length, sha256: manifest.sha256 }))
