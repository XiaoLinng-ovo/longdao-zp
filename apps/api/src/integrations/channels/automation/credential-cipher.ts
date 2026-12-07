import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { ChannelConnectionScope, ChannelCredentialEnvelope } from '@smartrecruit-pro/contracts'
import { channelScopeKey } from './scope.js'

const MAX_BYTES = 8 * 1024 * 1024
const keyIdPattern = /^[A-Za-z0-9_-]{1,64}$/

export class ChannelCredentialError extends Error {
  readonly code = 'CHANNEL_CREDENTIAL_INVALID'
  constructor() { super('Channel credential state is unavailable or invalid') }
}

function revision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new ChannelCredentialError()
}

function decode(value: string, bytes?: number): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_BYTES / 3) * 4) {
    throw new ChannelCredentialError()
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length > MAX_BYTES || (bytes !== undefined && decoded.length !== bytes) || decoded.toString('base64') !== value) throw new ChannelCredentialError()
  return decoded
}

function additionalData(scope: ChannelConnectionScope, keyId: string, value: number): Buffer {
  return Buffer.from(JSON.stringify(['channel-credential', 1, 'aes-256-gcm', keyId, value, channelScopeKey(scope)]))
}

// This seals serialized state only. Runtime profile storage/mount isolation is separate.
export class ChannelCredentialCipher {
  private readonly keys: ReadonlyMap<string, Buffer>
  constructor(keys: ReadonlyMap<string, Uint8Array>, private readonly activeKeyId: string) {
    if (!keyIdPattern.test(activeKeyId) || !keys.has(activeKeyId)) throw new ChannelCredentialError()
    this.keys = new Map([...keys].map(([id, key]) => {
      if (!keyIdPattern.test(id) || key.byteLength !== 32) throw new ChannelCredentialError()
      return [id, Buffer.from(key)]
    }))
  }

  seal(scope: ChannelConnectionScope, value: number, state: Uint8Array): ChannelCredentialEnvelope {
    revision(value)
    if (!(state instanceof Uint8Array) || !state.byteLength || state.byteLength > MAX_BYTES) throw new ChannelCredentialError()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.activeKeyId)!, iv)
    cipher.setAAD(additionalData(scope, this.activeKeyId, value))
    const ciphertext = Buffer.concat([cipher.update(state), cipher.final()])
    return { format: 1, algorithm: 'aes-256-gcm', keyId: this.activeKeyId, revision: value,
      iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') }
  }

  open(scope: ChannelConnectionScope, expectedRevision: number, envelope: ChannelCredentialEnvelope): Buffer {
    try {
      revision(expectedRevision)
      if (!envelope || envelope.format !== 1 || envelope.algorithm !== 'aes-256-gcm' || envelope.revision !== expectedRevision
        || !keyIdPattern.test(envelope.keyId) || !this.keys.has(envelope.keyId)) throw new ChannelCredentialError()
      const decipher = createDecipheriv('aes-256-gcm', this.keys.get(envelope.keyId)!, decode(envelope.iv, 12))
      decipher.setAAD(additionalData(scope, envelope.keyId, expectedRevision))
      decipher.setAuthTag(decode(envelope.tag, 16))
      const encrypted = decode(envelope.ciphertext)
      if (!encrypted.length) throw new ChannelCredentialError()
      return Buffer.concat([decipher.update(encrypted), decipher.final()])
    } catch { throw new ChannelCredentialError() }
  }
}
