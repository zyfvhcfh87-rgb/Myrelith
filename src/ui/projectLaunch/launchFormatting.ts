import type { FrameRate } from '../../domain/schema'
import { formatFrameRate } from '../frameRateLabel'

export function rateKey(rate: FrameRate): string {
  return `${rate.num}/${rate.den}`
}

export function formatRate(rate: FrameRate): string {
  const decimal = formatFrameRate(rate)
  return rate.den === 1
    ? `${decimal} fps`
    : `${decimal} fps (${rate.num}/${rate.den})`
}

export function formatLocalTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(timestamp))
}

export function isBusy(phase: string): boolean {
  return phase === 'reading-project'
    || phase === 'relinking'
    || phase === 'activating'
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return 'Unavailable'
  if (bytes < 1_024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB'] as const
  let value = bytes / 1_024
  let unit: (typeof units)[number] = units[0]
  for (const nextUnit of units.slice(1)) {
    if (value < 1_024) break
    value /= 1_024
    unit = nextUnit
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${unit}`
}
