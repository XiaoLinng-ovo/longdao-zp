import { apiClient } from '../../../shared/api'

export interface RecoveryFilters { from?: string; to?: string; failure?: 'connection'|'provider'|'validation'|'budget'|'configuration'|'other' }
export interface SummaryConfigurationDiagnostic { available: boolean; code: string; message: string; checkedAt: string; remoteVerified: false }
export interface SummaryDiagnostics {
 configuration: SummaryConfigurationDiagnostic; windowDays: number; sessionLimit: number
 sessions: Array<{status: string; count: number}>
 stages: Array<{source: string; phase: string; stages: number; attempts: number; failures: number; cacheHits: number; totalDurationMs: number; lastAttemptP50Ms: number|null; lastAttemptP95Ms: number|null}>
}
export async function loadSummaryDiagnostics(): Promise<SummaryDiagnostics> {
 return (await apiClient.getJson<SummaryDiagnostics>('/interviews/summary-recovery/diagnostics')).data
}
export interface RecoveryBatch {
  filters?: RecoveryFilters
  configuration?: SummaryConfigurationDiagnostic
  id: string; state: 'preview' | 'running' | 'paused' | 'completed'
  items: Array<{ sessionId: string; interviewId: string; interviewNo?: string; title?: string; revision: number; reason?: string; state: 'waiting' | 'queued' | 'ready' | 'failed' | 'skipped' }>
}
export async function loadRecoveryBatches(): Promise<RecoveryBatch[]> {
  return (await apiClient.getJson<RecoveryBatch[]>('/interviews/summary-recovery/batches')).data
}
export async function previewRecoveryBatch(filters: RecoveryFilters = {}): Promise<RecoveryBatch> {
  return (await apiClient.postJson<RecoveryBatch>('/interviews/summary-recovery/batches', filters)).data
}
export async function updateRecoveryBatch(id: string, action: 'confirm' | 'pause' | 'resume'): Promise<RecoveryBatch> {
  return (await apiClient.postJson<RecoveryBatch>('/interviews/summary-recovery/batches/' + id + '/' + action, {})).data
}

export interface SummaryEvidence { pairId?: string; turnId?: string; quote: string }
export interface SummaryFinding { text: string; evidence: SummaryEvidence[] }
export interface SummaryDimension extends SummaryFinding { name: string; score: number }
export interface SummaryRecommendation extends SummaryFinding { outcome: 'advance' | 'reject' | 'hold' }
export interface ActualInterviewPair {
  id: string; question: string; answer: string; questionSegmentIds: string[]; answerSegmentIds: string[]
  startMs: number; endMs: number; kind: 'assessment' | 'logistics' | 'unreviewed'
}
export interface TranscriptTurn { id: string; segmentIds: string[]; role: 'interviewer' | 'candidate' | 'unknown'; text: string; startMs: number; endMs: number; kind?: ActualInterviewPair['kind'] }
export interface InterviewSummaryReport {
  version: 'actual-dialogue-v1' | 'whole-dialogue-v2'; generatedAt: string; model: string | null; overallScore: number | null; summary: string
  dimensions: SummaryDimension[]; strengths: SummaryFinding[]; concerns: SummaryFinding[]; unassessed: string[]; warnings: string[]
  recommendation?: SummaryRecommendation | null
  reviewRequired?: boolean
  pairs: ActualInterviewPair[]; transcript: TranscriptTurn[]; advisoryOnly: true; applicationStatusMutation: 'none'
}
export async function loadInterviewSummaryVersions(interviewId: string): Promise<Array<{ id: string; revision: number; report: InterviewSummaryReport; createdAt: string }>> { return (await apiClient.getJson<Array<{ id: string; revision: number; report: InterviewSummaryReport; createdAt: string }>>('/interviews/' + interviewId + '/summary/versions')).data }

export interface InterviewSummaryView {
  sessionId: string; status: 'none' | 'pending' | 'generating' | 'ready' | 'failed'
  report: InterviewSummaryReport | null; error: string | null; revision: number; stale?: boolean; errorCode?: string | null; phase?: 'queued' | 'retry_wait' | 'transcribing' | 'role_review' | 'scoring' | 'failed' | 'ready' | 'idle'
}
export async function loadInterviewSummary(interviewId: string): Promise<InterviewSummaryView | null> {
  return (await apiClient.getJson<InterviewSummaryView | null>(`/interviews/${interviewId}/summary`)).data
}
export async function requestInterviewSummary(interviewId: string): Promise<InterviewSummaryView> {
  return (await apiClient.postJson<InterviewSummaryView>(`/interviews/${interviewId}/summary`, {})).data
}
