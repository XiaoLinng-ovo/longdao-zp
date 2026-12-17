import { createDatabasePool } from '../apps/api/dist/src/db/connection.js'
import { loadDatabaseConfig } from '../apps/api/dist/src/db/config.js'
import { importChannelLoginConfig } from '../apps/api/dist/src/integrations/channels/automation/login-runtime-settings.js'

const args = process.argv.slice(2)
if (args.length > 1 || (args.length && args[0] !== '--apply')) {
  console.error('Usage: node scripts/import-channel-login-config.mjs [--apply]')
  process.exit(1)
}
const database = loadDatabaseConfig()
const pool = createDatabasePool(database)
try {
  const result = await importChannelLoginConfig(pool, args[0] === '--apply')
  console.log(JSON.stringify({ ...result, database: database.target }))
} catch (error) {
  const reason = /^[A-Z][A-Z_]+$/.test(error?.code ?? '') ? error.code
    : /^CHANNEL_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'VERIFY_DATABASE_AND_MIGRATIONS'
  console.error('CHANNEL_LOGIN_CONFIG_IMPORT_FAILED: ' + reason)
  process.exitCode = 1
} finally { await pool.end() }
