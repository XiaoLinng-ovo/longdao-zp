import type { ChannelConnectionScope } from '@smartrecruit-pro/contracts'

export class ChannelScopeError extends Error {
  readonly code = 'CHANNEL_SCOPE_INVALID'
  constructor() { super('Invalid channel connection scope') }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function normalizeChannelScope(input: ChannelConnectionScope): ChannelConnectionScope {
  if (!input || !['boss', 'liepin', '51job'].includes(input.provider)) throw new ChannelScopeError()
  for (const value of [input.organizationId, input.ownerUserId, input.connectionId]) {
    if (typeof value !== 'string' || !uuid.test(value)) throw new ChannelScopeError()
  }
  return {
    organizationId: input.organizationId.toLowerCase(), ownerUserId: input.ownerUserId.toLowerCase(),
    provider: input.provider, connectionId: input.connectionId.toLowerCase(),
  }
}

export function channelScopeKey(input: ChannelConnectionScope): string {
  const scope = normalizeChannelScope(input)
  return JSON.stringify([scope.organizationId, scope.ownerUserId, scope.provider, scope.connectionId])
}
