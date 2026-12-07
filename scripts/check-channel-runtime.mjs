import '../apps/api/dist/src/env.js'
import { readChannelLoginConfig } from '../apps/api/dist/src/integrations/channels/automation/login-config.js'
import { desktopLoginOptions } from '../apps/api/dist/src/integrations/channels/automation/desktop-login-child.js'
import { preflightDesktop } from '../apps/api/dist/src/integrations/channels/automation/desktop-broker.js'

try {
  const config = readChannelLoginConfig(process.env.CHANNEL_CONNECTION_MANAGEMENT === 'on')
  if (!config) {
    console.log(JSON.stringify({ enabled: false, ready: false, reason: 'Channel connection management or channel login is disabled' }))
    process.exitCode = 1
  } else {
    try {
      const publishingEnabled = process.env.CHANNEL_PUBLICATION_ENABLED === 'on'
      if (config.endpoint) {
        const response = await fetch(new URL('/health', config.endpoint), { headers: { authorization: 'Bearer ' + config.token },
          redirect: 'error', signal: AbortSignal.timeout(5000) })
        const status = await response.json()
        if (!response.ok || status.service !== 'smartrecruit-channel-desktop' || status.protocol !== 1) throw new Error('CHANNEL_DESKTOP_UNAVAILABLE')
        if (publishingEnabled && status.publicationProtocol !== 1) throw new Error('CHANNEL_PUBLICATION_EXECUTOR_UNAVAILABLE')
      } else await preflightDesktop(desktopLoginOptions(), false)
      console.log(JSON.stringify({ enabled: true, ready: true, transport: config.mode, capacity: config.capacity,
        credentialKeyIds: [...config.keys.keys()], activeKeyId: config.activeKeyId,
        platformAuthenticated: false, publishingEnabled, platformPublicationVerified: false, messagingEnabled: false }))
    } finally { for (const key of config.keys.values()) key.fill(0) }
  }
} catch {
  console.error('CHANNEL_RUNTIME_NOT_READY: Check login switches, stable credential keys, executor authentication and deployment policy. No platform login has been verified.')
  process.exitCode = 1
}
