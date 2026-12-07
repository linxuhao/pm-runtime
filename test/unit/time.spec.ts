import { test } from 'node:test'
import assert from 'node:assert/strict'

import { contextTimeLine, formatTime, resolveZone, timeLine } from '../../core/time'

const AT = Date.UTC(2026, 11, 6, 9, 30, 59)

test('the time reads in the human\'s zone, to the minute, with its offset', () => {
  assert.equal(formatTime(AT, 'Asia/Shanghai'), '2026-12-06 17:30 Asia/Shanghai (UTC+08:00)')
  assert.equal(formatTime(AT, 'Asia/Kolkata'), '2026-12-06 15:00 Asia/Kolkata (UTC+05:30)')
  assert.equal(formatTime(AT, 'America/Los_Angeles'), '2026-12-06 01:30 America/Los_Angeles (UTC-08:00)')
  assert.equal(formatTime(AT, 'UTC'), '2026-12-06 09:30 UTC (UTC+00:00)')
  // Daylight saving moves the offset, and the date can differ from UTC's.
  assert.equal(formatTime(Date.UTC(2026, 6, 1, 23, 15), 'Europe/Paris'), '2026-07-02 01:15 Europe/Paris (UTC+02:00)')
  // Midnight is 00, never 24.
  assert.equal(formatTime(Date.UTC(2026, 11, 6, 16, 5), 'Asia/Shanghai'), '2026-12-07 00:05 Asia/Shanghai (UTC+08:00)')
})

test('an unknown or empty zone falls back to the host\'s', () => {
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone
  assert.equal(resolveZone('Mars/Olympus'), host)
  assert.equal(resolveZone(''), host)
  assert.equal(resolveZone('  Asia/Tokyo '), 'Asia/Tokyo')
  assert.match(timeLine(AT, 'Mars/Olympus'), /^\[time\] 2026-12-0[56] \d\d:\d\d \S+ \(UTC[+-]\d\d:\d\d\)$/)
})

test('a worker\'s time line: the PM\'s zone, and the command that reads the clock in it', () => {
  assert.equal(contextTimeLine(AT, 'Europe/Paris'), 'Time: 2026-12-06 10:30 Europe/Paris (UTC+01:00). Write times in this zone; for a fresh one: TZ=Europe/Paris date')
  // An unknown zone is the host's, in the command too.
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone
  assert.ok(contextTimeLine(AT, 'Mars/Olympus').endsWith(`TZ=${host} date`))
})
