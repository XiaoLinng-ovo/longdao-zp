import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
test('channel deployment artifacts ship in both image and native release paths', () => {
  const manifest = 'apps/channel-worker/package.json'
  const seccomp = 'apps/channel-desktop-agent/seccomp-browser.json'
  for (const file of ['Dockerfile', 'deploy/Dockerfile.api', 'scripts/runtime-release.mjs']) {
    const source = read(file)
    assert.ok(source.includes(manifest), file + ' must include workspace manifest')
    assert.ok(source.includes('check-channel-runtime.mjs'), file + ' must include runtime doctor')
    assert.ok(source.includes('channel-runtime-check.mjs'), file + ' must include runtime doctor helper')
    if (file !== 'Dockerfile') assert.ok(source.includes(seccomp), file + ' must include desktop security profile')
  }
  assert.ok(read('Dockerfile.dockerignore').includes('!' + seccomp))
  assert.ok(read('Dockerfile.dockerignore').includes('!scripts/lib/channel-runtime-check.mjs'))
  assert.ok(read('scripts/package-server-source.mjs').includes('compose.channels.yml'))
})
test('public API configuration is disabled by default and never receives a Docker socket', () => {
  const example = read('deploy/runtime.production.env.example')
  assert.doesNotMatch(example, /^CHANNEL_(?:LOGIN_ENABLED|CONNECTION_MANAGEMENT|PUBLICATION_ENABLED)=/m)
  const defaults = read('db/migrations/0128_database_runtime_defaults.sql')
  assert.match(defaults, /\('runtime\.channel_connection_management', 'false'::jsonb\)/)
  assert.match(defaults, /\('runtime\.channel_publication_enabled', 'false'::jsonb\)/)
  assert.match(example, /^CHANNEL_DESKTOP_TRANSPORT=remote$/m)
  const overlay = read('compose.channels.yml')
  assert.match(overlay, /CHANNEL_DESKTOP_TRANSPORT: remote/)
  assert.doesNotMatch(overlay, /\/var\/run\/docker\.sock/)
  assert.doesNotMatch(overlay, /CHANNEL_(?:LOGIN_ENABLED|CONNECTION_MANAGEMENT|PUBLICATION_ENABLED):/)
  assert.equal((overlay.match(/read_only: true/g) ?? []).length, 2)
})
