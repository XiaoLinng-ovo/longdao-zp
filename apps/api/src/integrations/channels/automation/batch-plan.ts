import type { ChannelBatchPhase, ChannelBatchSlot, ChannelConnectionScope } from '@smartrecruit-pro/contracts'
import { channelScopeKey } from './scope.js'

export const CHANNEL_BATCH_TIMEZONE = 'Asia/Shanghai' as const
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: CHANNEL_BATCH_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
})

function validDate(now: Date): void {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('CHANNEL_BATCH_TIME_INVALID')
}

export function channelBusinessDate(now: Date): string {
  validDate(now)
  const parts = formatter.formatToParts(now)
  const part = (type: string) => parts.find(entry => entry.type === type)!.value
  return `${part('year')}-${part('month')}-${part('day')}`
}

function dateAt(businessDate: string, time: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)) throw new Error('CHANNEL_BATCH_DATE_INVALID')
  // The product schedule is explicitly Shanghai time, never the host timezone.
  const date = new Date(`${businessDate}T${time}:00+08:00`)
  validDate(date)
  if (channelBusinessDate(new Date(`${businessDate}T12:00:00+08:00`)) !== businessDate) throw new Error('CHANNEL_BATCH_DATE_INVALID')
  return date
}

function shiftDate(date: string, days: number): string {
  return channelBusinessDate(new Date(dateAt(date, '12:00').getTime() + days * 86_400_000))
}

export function channelBatchSlot(businessDate: string, phase: ChannelBatchPhase): ChannelBatchSlot {
  if (phase !== 'request_resume' && phase !== 'collect_resume') throw new Error('CHANNEL_BATCH_PHASE_INVALID')
  const startsAt = dateAt(businessDate, phase === 'request_resume' ? '05:00' : '22:00').toISOString()
  const dispatchUntil = phase === 'request_resume' ? dateAt(businessDate, '12:00') : dateAt(shiftDate(businessDate, 1), '04:30')
  return { businessDate, timezone: CHANNEL_BATCH_TIMEZONE, phase, startsAt, dispatchUntil: dispatchUntil.toISOString(), cutoffAt: startsAt }
}

export function dueChannelBatchSlots(now: Date): ChannelBatchSlot[] {
  validDate(now)
  const date = channelBusinessDate(now)
  const candidates = [channelBatchSlot(shiftDate(date, -1), 'collect_resume'),
    channelBatchSlot(date, 'request_resume'), channelBatchSlot(date, 'collect_resume')]
  return candidates.filter(slot => now.getTime() >= Date.parse(slot.startsAt) && now.getTime() < Date.parse(slot.dispatchUntil))
}

export function channelBatchAccountKey(scope: ChannelConnectionScope, slot: ChannelBatchSlot): string {
  const canonical = channelBatchSlot(slot.businessDate, slot.phase)
  if (JSON.stringify(canonical) !== JSON.stringify({
    businessDate: slot.businessDate, timezone: slot.timezone, phase: slot.phase, startsAt: slot.startsAt,
    dispatchUntil: slot.dispatchUntil, cutoffAt: slot.cutoffAt,
  })) throw new Error('CHANNEL_BATCH_SLOT_INVALID')
  return JSON.stringify([channelScopeKey(scope), slot.businessDate, slot.phase])
}
