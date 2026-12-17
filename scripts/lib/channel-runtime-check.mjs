export async function checkChannelRuntime({ pool, env = process.env, readSetting, readIntegrations,
  readLoginConfig, desktopOptions, preflight, preflightCli, fetchImpl = fetch }) {
  const issues = []
  let managementEnabled = false, publicationEnabled = false, bossEnabled = false
  try { managementEnabled = await readSetting(pool, 'runtime.channel_connection_management', false) === true }
  catch { issues.push('CHANNEL_MANAGEMENT_SETTING_UNAVAILABLE') }
  try { publicationEnabled = await readSetting(pool, 'runtime.channel_publication_enabled', false) === true }
  catch { issues.push('CHANNEL_PUBLICATION_SETTING_UNAVAILABLE') }
  try {
    const values = await readIntegrations(pool)
    bossEnabled = values.CHANNEL_BOSS_ENABLED === true || String(values.CHANNEL_BOSS_ENABLED ?? '').trim().toLowerCase() === 'true'
  } catch { issues.push('CHANNEL_PROVIDER_SETTINGS_UNAVAILABLE') }

  let config
  try {
    config = await readLoginConfig(true, env)
    if (!config) issues.push('CHANNEL_CREDENTIAL_KEYRING_MISSING')
  } catch (error) {
    if (error?.message === 'CHANNEL_LOGIN_DB_CONFIG_MISSING') issues.push('CHANNEL_LOGIN_DB_CONFIG_MISSING')
    else if (error?.code === 'PLATFORM_SETTINGS_DECRYPTION_FAILED') issues.push('CHANNEL_LOGIN_DB_CONFIG_DECRYPTION_FAILED')
    else issues.push('CHANNEL_EXECUTOR_CONFIGURATION_INVALID')
  }

  if (!managementEnabled) issues.push('CHANNEL_CONNECTION_MANAGEMENT_DISABLED_IN_DATABASE')
  if (!bossEnabled) issues.push('BOSS_PROVIDER_DISABLED_IN_DATABASE')

  try {
    if (config) {
      try {
        if (config.mode === 'boss-cli') {
          if (!config.cli || !preflightCli) throw new Error('Missing CLI configuration')
          await preflightCli(config.cli)
        } else if (config.endpoint) {
          const native = config.mode === 'native'
          const response = await fetchImpl(new URL(native ? '/v1/health' : '/health', config.endpoint), {
            headers: { authorization: 'Bearer ' + config.token }, redirect: 'error', signal: AbortSignal.timeout(5000),
          })
          const status = await response.json()
          if (!response.ok || status.service !== (native ? 'smartrecruit-boss-native' : 'smartrecruit-channel-desktop')
            || status.protocol !== 1 || (native && status.state !== 'ready')) {
            issues.push('CHANNEL_EXECUTOR_AUTH_OR_PROTOCOL_FAILED')
          } else if (publicationEnabled && status.publicationProtocol !== 1) {
            issues.push('CHANNEL_PUBLICATION_EXECUTOR_PROTOCOL_UNAVAILABLE')
          }
        } else {
          await preflight(desktopOptions(), env.NODE_ENV === 'production')
        }
      } catch { issues.push('CHANNEL_EXECUTOR_UNREACHABLE_OR_POLICY_FAILED') }
    }

    const ready = issues.length === 0
    return {
      enabled: managementEnabled,
      ready,
      providerEnabled: bossEnabled,
      configurationSource: env.CHANNEL_LOGIN_CONFIG_INSTANCE === undefined ? 'environment' : 'postgresql',
      transport: config?.mode ?? null,
      capacity: config?.capacity ?? null,
      credentialKeyIds: config ? [...config.keys.keys()] : [],
      activeKeyId: config?.activeKeyId ?? null,
      publishingEnabled: publicationEnabled,
      platformAuthenticated: false,
      platformPublicationVerified: false,
      messagingEnabled: false,
      issues,
    }
  } finally {
    // The doctor only needs key IDs; never retain plaintext key material after the check.
    if (config?.keys instanceof Map) {
      for (const key of config.keys.values()) if (Buffer.isBuffer(key)) key.fill(0)
    }
  }
}
