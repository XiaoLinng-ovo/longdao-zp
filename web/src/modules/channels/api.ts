import type { BrowserChannelProvider, ChannelConnectionCapabilities, ChannelConnectionPage, ChannelConnectionRecord, ChannelLoginAction, ChannelLoginView } from '@smartrecruit-pro/contracts'
import { apiClient } from '../../shared/api'

const path = '/channel-connections'
export async function getConnectionCapabilities(): Promise<ChannelConnectionCapabilities> {
  return (await apiClient.getJson<ChannelConnectionCapabilities>(`${path}/capabilities`)).data
}
export async function getPersonalConnection(id: string): Promise<ChannelConnectionRecord> {
  return (await apiClient.getJson<ChannelConnectionRecord>(`${path}/${encodeURIComponent(id)}`)).data
}
export async function listPersonalConnections(after?: string): Promise<ChannelConnectionPage> {
  const query = new URLSearchParams({ limit: '20' })
  if (after) query.set('after', after)
  return (await apiClient.getJson<ChannelConnectionPage>(`${path}?${query}`)).data
}
export async function createPersonalConnection(label: string, provider: BrowserChannelProvider): Promise<ChannelConnectionRecord> {
  return (await apiClient.postJson<ChannelConnectionRecord>(path, { provider, label })).data
}
export async function renamePersonalConnection(id: string, expectedRevision: number, label: string): Promise<ChannelConnectionRecord> {
  return (await apiClient.patchJson<ChannelConnectionRecord>(`${path}/${encodeURIComponent(id)}`, { expectedRevision, label })).data
}
export async function setPersonalConnectionEnabled(id: string, expectedRevision: number, enabled: boolean): Promise<ChannelConnectionRecord> {
  return (await apiClient.postJson<ChannelConnectionRecord>(`${path}/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`, { expectedRevision })).data
}
export async function deleteUnusedPersonalConnection(id: string, expectedRevision: number): Promise<void> {
  await apiClient.postJson<{ deleted: true }>(`${path}/${encodeURIComponent(id)}/delete`, { expectedRevision })
}
export async function recoverPersonalConnection(id: string, expectedRevision: number): Promise<ChannelConnectionRecord> {
  return (await apiClient.postJson<ChannelConnectionRecord>(`${path}/${encodeURIComponent(id)}/recover`, { expectedRevision, confirmed: true })).data
}
export async function logoutPersonalConnection(id: string, expectedRevision: number): Promise<ChannelConnectionRecord> {
  return (await apiClient.postJson<ChannelConnectionRecord>(`${path}/${encodeURIComponent(id)}/logout`, { expectedRevision, confirmed: true })).data
}

const loginPath = (id: string, sessionId?: string) => `${path}/${encodeURIComponent(id)}/login${sessionId ? '/' + encodeURIComponent(sessionId) : ''}`
export async function startPersonalLogin(id: string, expectedRevision: number): Promise<ChannelLoginView> {
  return (await apiClient.postJson<ChannelLoginView>(loginPath(id), { expectedRevision })).data
}
export async function readPersonalLogin(id: string, sessionId: string): Promise<ChannelLoginView> {
  return (await apiClient.getJson<ChannelLoginView>(loginPath(id, sessionId))).data
}
export async function actPersonalLogin(id: string, sessionId: string, expectedSequence: number, action: ChannelLoginAction): Promise<ChannelLoginView> {
  return (await apiClient.postJson<ChannelLoginView>(loginPath(id, sessionId) + '/action', { expectedSequence, action })).data
}
export async function stopPersonalLogin(id: string, sessionId: string): Promise<ChannelLoginView> {
  return (await apiClient.deleteJson<ChannelLoginView>(loginPath(id, sessionId))).data
}
