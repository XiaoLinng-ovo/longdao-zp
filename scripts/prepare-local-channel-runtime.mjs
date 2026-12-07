import { randomBytes } from 'node:crypto'
import { readFile, access } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { preparePrivateRecoveryDirectory, writePrivateRecoveryFile } from './private-recovery-files.mjs'

const root = resolve(import.meta.dirname, '..')
const secrets = join(root, 'logs/runtime/channel-secrets')
await preparePrivateRecoveryDirectory(secrets)
const token = join(secrets, 'executor-token'), keys = join(secrets, 'credential-keys.json')
for (const [file, generate] of [[token, () => randomBytes(32).toString('hex')],
  [keys, () => JSON.stringify({ 'channel-v1': randomBytes(32).toString('base64') })]]) {
  try { await access(file) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await writePrivateRecoveryFile(file, generate())
  }
}
try { await access(join(secrets, 'before-channel.env')) } catch (error) {
  if (error.code !== 'ENOENT') throw error
  await writePrivateRecoveryFile(join(secrets, 'before-channel.env'), await readFile(join(root, '.env')))
}
console.log(JSON.stringify({ tokenFile: token, keyringFile: keys, existingKeysPreserved: true }))
