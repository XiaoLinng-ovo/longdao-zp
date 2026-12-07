import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { describe, it } from 'node:test'
import { ChannelCredentialCipher, ChannelCredentialError } from './credential-cipher.js'

const scope = () => ({ organizationId: randomUUID(), ownerUserId: randomUUID(), connectionId: randomUUID(), provider: 'boss' as const })
const cipher = () => new ChannelCredentialCipher(new Map([['key-1', randomBytes(32)]]), 'key-1')

describe('connection-scoped credential encryption', () => {
  it('encrypts state and decrypts only with the same scope and revision', () => {
    const vault = cipher(), owner = scope(), state = Buffer.from('{"cookies":["sensitive-state"]}')
    const envelope = vault.seal(owner, 1, state)
    assert.deepEqual(vault.open(owner, 1, envelope), state)
    assert.ok(!JSON.stringify(envelope).includes('sensitive-state'))
    assert.notEqual(vault.seal(owner, 1, state).iv, envelope.iv)
  })
  it('rejects cross-enterprise, cross-user, cross-connection and cross-provider use', () => {
    const vault = cipher(), owner = scope(), envelope = vault.seal(owner, 1, Buffer.from('private'))
    for (const field of ['organizationId', 'ownerUserId', 'connectionId'] as const) {
      assert.throws(() => vault.open({ ...owner, [field]: randomUUID() }, 1, envelope), ChannelCredentialError)
    }
    assert.throws(() => vault.open({ ...owner, provider: 'liepin' }, 1, envelope), ChannelCredentialError)
    assert.deepEqual(vault.open({ ...owner, organizationId: owner.organizationId.toUpperCase() }, 1, envelope), Buffer.from('private'))
  })
  it('rejects stale credentials and altered headers or ciphertext with a generic error', () => {
    const vault = cipher(), owner = scope(), envelope = vault.seal(owner, 2, Buffer.from('private'))
    assert.throws(() => vault.open(owner, 3, envelope), ChannelCredentialError)
    for (const modified of [{ ...envelope, revision: 3 }, { ...envelope, keyId: 'missing' },
      { ...envelope, iv: randomBytes(12).toString('base64') }, { ...envelope, tag: randomBytes(16).toString('base64') },
      { ...envelope, ciphertext: Buffer.from('altered').toString('base64') }, { ...envelope, algorithm: 'none' },
      { ...envelope, ciphertext: envelope.ciphertext + '\n' }]) {
      assert.throws(() => vault.open(owner, 2, modified as never), ChannelCredentialError)
    }
  })
  it('supports key rotation without allowing one key to impersonate another', () => {
    const key1 = randomBytes(32), key2 = randomBytes(32), owner = scope()
    const old = new ChannelCredentialCipher(new Map([['old', key1]]), 'old')
    const rotated = new ChannelCredentialCipher(new Map([['old', key1], ['new', key2]]), 'new')
    const envelope = old.seal(owner, 1, Buffer.from('private'))
    assert.equal(rotated.open(owner, 1, envelope).toString(), 'private')
    assert.equal(rotated.seal(owner, 2, Buffer.from('private')).keyId, 'new')
    assert.throws(() => rotated.open(owner, 1, { ...envelope, keyId: 'new' }), ChannelCredentialError)
  })
  it('copies key material and rejects invalid keys, payloads and revisions', () => {
    const key = randomBytes(32), owner = scope(), vault = new ChannelCredentialCipher(new Map([['key', key]]), 'key')
    const envelope = vault.seal(owner, 1, Buffer.from('private')); key.fill(0)
    assert.equal(vault.open(owner, 1, envelope).toString(), 'private')
    assert.throws(() => new ChannelCredentialCipher(new Map([['key', randomBytes(16)]]), 'key'), ChannelCredentialError)
    assert.throws(() => vault.seal(owner, 0, Buffer.from('private')), ChannelCredentialError)
    assert.throws(() => vault.seal(owner, 1, Buffer.alloc(0)), ChannelCredentialError)
    assert.throws(() => vault.seal(owner, 1, Buffer.alloc(8 * 1024 * 1024 + 1)), ChannelCredentialError)
  })
  it('handles a maximum-sized state without recursive base64 validation', () => {
    const vault = cipher(), owner = scope(), bytes = Buffer.alloc(8 * 1024 * 1024, 23)
    assert.deepEqual(vault.open(owner, 1, vault.seal(owner, 1, bytes)), bytes)
  })
})
