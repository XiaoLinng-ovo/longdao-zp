import { createDatabasePool } from '../apps/api/dist/src/db/connection.js'
import { PlatformRuntimeSettingsStore, readSystemSetting } from '../apps/api/dist/src/admin/platform-runtime-settings.js'
import { resolveChannelLoginConfig } from '../apps/api/dist/src/integrations/channels/automation/login-runtime-settings.js'
import { preflightBossCli } from '../apps/api/dist/src/integrations/channels/automation/boss-cli-child.js'
import { desktopLoginOptions } from '../apps/api/dist/src/integrations/channels/automation/desktop-login-child.js'
import { preflightDesktop } from '../apps/api/dist/src/integrations/channels/automation/desktop-broker.js'
import { checkChannelRuntime } from './lib/channel-runtime-check.mjs'

const pool = createDatabasePool()
try {
  const result = await checkChannelRuntime({
    pool,
    readSetting: readSystemSetting,
    readIntegrations: database => new PlatformRuntimeSettingsStore(database).get('channel_integrations'),
    readLoginConfig: (enabled, env) => resolveChannelLoginConfig(pool, enabled, env),
    desktopOptions: desktopLoginOptions,
    preflight: preflightDesktop,
    preflightCli: preflightBossCli,
  })
  console.log(JSON.stringify(result))
  if (!result.ready) process.exitCode = 1
} catch {
  console.error('CHANNEL_RUNTIME_CHECK_FAILED: Verify API database connectivity, migrations and runtime secrets.')
  process.exitCode = 1
} finally {
  await pool.end()
}
