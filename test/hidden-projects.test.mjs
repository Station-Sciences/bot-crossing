/**
 * The colony only draws repos with an open session.
 *
 * A harness never deletes a transcript, so left alone the map grows a zone for every repo you
 * have ever run a session in and never shrinks. `liveThreadsForColony` is the line that keeps it
 * to what is actually working: a live process, or a session closed inside a short grace window.
 * Everything older is still on disk and comes back the moment a session opens — it just stops
 * owning ground meanwhile.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ACTIVE_WINDOW_MS,
  isActiveToday,
  liveThreadsForColony,
} from '../src/game/hidden-projects.js'

const NOW = 1_000_000_000_000
const thread = (over = {}) => ({ id: 't', project: 'repo', archived: false, lastActivityAt: NOW, ...over })

test('a live process holds its ground however long it has been quiet', () => {
  const stale = thread({ lastActivityAt: NOW - 10 * ACTIVE_WINDOW_MS, hasLiveProcess: true })
  assert.equal(isActiveToday(stale, NOW), true)
})

test('a session closed inside the grace window keeps its ground', () => {
  assert.equal(isActiveToday(thread({ lastActivityAt: NOW - 60_000 }), NOW), true)
  assert.equal(isActiveToday(thread({ lastActivityAt: NOW - (ACTIVE_WINDOW_MS - 1) }), NOW), true)
})

test('a session closed longer than the grace window loses its ground', () => {
  assert.equal(isActiveToday(thread({ lastActivityAt: NOW - ACTIVE_WINDOW_MS - 1 }), NOW), false)
})

test('a stale repo comes back the instant its session opens again', () => {
  const stale = thread({ lastActivityAt: NOW - 10 * ACTIVE_WINDOW_MS })
  assert.equal(isActiveToday(stale, NOW), false)
  assert.equal(isActiveToday({ ...stale, hasLiveProcess: true }, NOW), true)
})

test('a thread with no activity stamp at all is treated as long gone', () => {
  assert.equal(isActiveToday({ id: 't', project: 'repo' }, NOW), false)
})

test('the colony draws only the repos with an open or just-closed session', () => {
  const threads = [
    thread({ id: 'fresh', lastActivityAt: NOW - 1000 }),
    thread({ id: 'live', lastActivityAt: NOW - 5 * ACTIVE_WINDOW_MS, hasLiveProcess: true }),
    thread({ id: 'stale', lastActivityAt: NOW - 2 * ACTIVE_WINDOW_MS }),
  ]
  const drawn = liveThreadsForColony(threads, new Set(), new Set(), NOW).map((t) => t.id)
  assert.deepEqual(drawn, ['fresh', 'live'], 'the long-closed repo is folded away, the live one is not')
})

test('active-session is applied on top of archive and hide, not instead of them', () => {
  const threads = [
    thread({ id: 'archivedId', lastActivityAt: NOW }),
    thread({ id: 'hiddenId', project: 'secret', lastActivityAt: NOW }),
    thread({ id: 'ok', lastActivityAt: NOW }),
  ]
  const drawn = liveThreadsForColony(threads, new Set(['archivedId']), new Set(['secret']), NOW).map((t) => t.id)
  assert.deepEqual(drawn, ['ok'])
})
