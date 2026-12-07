// GENERATED from core/time.ts by scripts/sync-core.mjs. Do not edit: edit core/time.ts and run npm run sync.
// The current time as the human reads it: their timezone, to the minute. The engine does not
// know the human's zone (the session may run on a server), so it is an option; left empty,
// the zone of the machine Claude Code runs on.

const hostZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** An IANA zone the runtime knows, else the host's. */
export function resolveZone(timeZone?: string): string {
  const wanted = timeZone?.trim()
  if (!wanted) return hostZone()
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: wanted })
    return wanted
  } catch {
    return hostZone()
  }
}

/** `2026-12-06 17:23 Asia/Shanghai (UTC+08:00)`; UTC when the runtime has no zone data. */
export function formatTime(ms: number, timeZone?: string): string {
  const zone = resolveZone(timeZone)
  try {
    const parts: Record<string, string> = {}
    for (const p of new Intl.DateTimeFormat('en-US', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
    }).formatToParts(new Date(ms))) parts[p.type] = p.value
    const offset = (parts.timeZoneName ?? 'GMT').replace('GMT', '') || '+00:00'
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${zone} (UTC${offset})`
  } catch {
    return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC (UTC+00:00)`
  }
}

/** The line a user message, or a tool result in a long turn, carries. */
export const timeLine = (ms: number, timeZone?: string): string => `[time] ${formatTime(ms, timeZone)}`

/**
 * The line a worker's or reviewer's <pm-context> carries: the time it was sent, in the PM's
 * zone, and how to read the clock in that zone. Fixed for the spawn, so its prompt caches.
 */
export const contextTimeLine = (ms: number, timeZone?: string): string =>
  `Time: ${formatTime(ms, timeZone)}. Write times in this zone; for a fresh one: TZ=${resolveZone(timeZone)} date`

/** A newer time rides on a tool result once this long has passed since the model last saw one. */
export const STAMP_EVERY_MS = 60_000
