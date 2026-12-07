import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const prefix = 'smartrecruit-login-session-'

export async function createLoginProfile() {
  const parent = await realpath(tmpdir())
  const directory = await mkdtemp(join(parent, prefix))
  const canonical = await realpath(directory)
  const validate = async () => {
    if (dirname(canonical) !== parent || !basename(canonical).startsWith(prefix)
      || await realpath(directory) !== canonical) throw new Error('CHANNEL_LOGIN_PROFILE_CHANGED')
  }
  await validate()
  return {
    directory: canonical,
    // Only the owning context's confirmed shutdown permits profile deletion.
    async removeAfterClose() {
      await validate()
      await rm(canonical, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    },
  }
}
