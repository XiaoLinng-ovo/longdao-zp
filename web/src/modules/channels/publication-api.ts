import type { ChannelLoginView, ChannelPublicationDraft, ChannelPublicationExecution, ChannelPublicationWorkspace, SaveChannelPublicationDraft } from '@smartrecruit-pro/contracts'
import { apiClient } from '../../shared/api'

const path = (jobId: string) => `/jobs/${encodeURIComponent(jobId)}/channel-publications`
export async function getPublicationWorkspace(jobId: string): Promise<ChannelPublicationWorkspace> {
  return (await apiClient.getJson<ChannelPublicationWorkspace>(path(jobId))).data
}
export async function savePublicationDraft(jobId: string, input: SaveChannelPublicationDraft): Promise<ChannelPublicationDraft> {
  return (await apiClient.postJson<ChannelPublicationDraft>(path(jobId), input)).data
}
export async function startPublicationExecution(jobId: string, input: { connectionId: string; connectionRevision: number; expectedRevision: number; expectedSourceHash: string }): Promise<{ execution: ChannelPublicationExecution; login: ChannelLoginView }> {
  return (await apiClient.postJson<{ execution: ChannelPublicationExecution; login: ChannelLoginView }>(`${path(jobId)}/executions`, input)).data
}
export async function getPublicationExecution(jobId: string, id: string): Promise<ChannelPublicationExecution> {
  return (await apiClient.getJson<ChannelPublicationExecution>(`${path(jobId)}/executions/${encodeURIComponent(id)}`)).data
}
export async function actPublicationExecution(jobId: string, execution: ChannelPublicationExecution, action: 'prepare' | 'confirm' | 'close'): Promise<ChannelPublicationExecution> {
  return (await apiClient.postJson<ChannelPublicationExecution>(`${path(jobId)}/executions/${encodeURIComponent(execution.id)}/${action}`,
    { expectedRevision: execution.revision, ...(action === 'confirm' ? { digest: execution.confirmationDigest } : {}) })).data
}
