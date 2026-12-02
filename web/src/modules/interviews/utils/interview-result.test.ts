import { describe, expect, it } from 'vitest'
import { aiScoreLabel } from './interview-result'
import type { InterviewView } from '../api'

describe('AI scoring labels', () => {
  it.each([
    ['failed', '分析失败'], ['stale', '待重新评分'], ['insufficient', '证据不足'],
    ['queued', '排队等待评分'], ['pending', '排队等待评分'],
    ['retry_wait', '等待自动重试'], ['generating', '分析中'],
  ])('does not show a retained old score for %s', (aiScoreStatus, expected) => {
    expect(aiScoreLabel({ aiScoreStatus, aiScore: 82 } as InterviewView)).toBe(expected)
  })
  it('shows a current completed score', () => {
    expect(aiScoreLabel({ aiScoreStatus: 'ready', aiScore: 82 } as InterviewView)).toBe('82.0')
  })
})
