/**
 * The "reopen a colony" catalogue lists every repo you have a thread in — dormant ones
 * included — so the panel can wake one back up. These tests pin the grouping and the search,
 * the pure half the DOM only renders.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildReopenCatalog, filterReopenCatalog } from '../src/game/reopen.js'
import { ACTIVE_WINDOW_MS } from '../src/game/hidden-projects.js'

const NOW = 1_000_000_000_000
const thread = (over = {}) => ({
  id: 't',
  project: 'repo',
  projectPath: '/home/me/repo',
  harness: 'claude-code',
  harnessName: 'Claude Code',
  title: 'A thread',
  lastActivityAt: NOW,
  canOpen: true,
  ref: { sessionId: 's' },
  ...over,
})

test('groups threads by repo and lists every repo, dormant included', () => {
  const catalog = buildReopenCatalog(
    [
      thread({ id: 'a', project: 'alpha', lastActivityAt: NOW }),
      thread({ id: 'b', project: 'beta', lastActivityAt: NOW - 10 * ACTIVE_WINDOW_MS }),
      thread({ id: 'c', project: 'alpha', lastActivityAt: NOW - 5000 }),
    ],
    NOW
  )
  assert.deepEqual(
    catalog.map((r) => r.name),
    ['alpha', 'beta'],
    'both repos are offered, alpha first because it was touched most recently'
  )
  assert.equal(catalog[0].conversations.length, 2)
})

test('sorts repos by most recent activity, conversations too', () => {
  const catalog = buildReopenCatalog(
    [
      thread({ id: 'old', project: 'alpha', lastActivityAt: NOW - 9000 }),
      thread({ id: 'new', project: 'alpha', lastActivityAt: NOW - 1000 }),
    ],
    NOW
  )
  assert.deepEqual(catalog[0].conversations.map((c) => c.id), ['new', 'old'])
})

test('marks a repo live when any thread still holds ground, dormant otherwise', () => {
  const catalog = buildReopenCatalog(
    [
      thread({ id: 'live', project: 'alpha', hasLiveProcess: true, lastActivityAt: NOW - 100 * ACTIVE_WINDOW_MS }),
      thread({ id: 'cold', project: 'beta', lastActivityAt: NOW - 100 * ACTIVE_WINDOW_MS }),
    ],
    NOW
  )
  const byName = Object.fromEntries(catalog.map((r) => [r.name, r]))
  assert.equal(byName.alpha.live, true)
  assert.equal(byName.beta.live, false)
})

test('picks the most common path and harness for a repo', () => {
  const catalog = buildReopenCatalog(
    [
      thread({ id: 'a', projectPath: '/a', harness: 'claude-code' }),
      thread({ id: 'b', projectPath: '/a', harness: 'claude-code' }),
      thread({ id: 'c', projectPath: '/b', harness: 'codex' }),
    ],
    NOW
  )
  assert.equal(catalog[0].path, '/a')
  assert.equal(catalog[0].harness, 'claude-code')
})

test('carries the reopen ref and canOpen flag through to each conversation', () => {
  const catalog = buildReopenCatalog(
    [
      thread({ id: 'open', ref: { sessionId: 'x' }, canOpen: true }),
      thread({ id: 'shut', ref: null, canOpen: false }),
    ],
    NOW
  )
  const convs = Object.fromEntries(catalog[0].conversations.map((c) => [c.id, c]))
  assert.deepEqual(convs.open.ref, { sessionId: 'x' })
  assert.equal(convs.open.canOpen, true)
  assert.equal(convs.shut.canOpen, false)
})

test('skips archived threads and errands', () => {
  const catalog = buildReopenCatalog(
    [
      thread({ id: 'ok' }),
      thread({ id: 'gone', archived: true }),
      thread({ id: 'errand', parentId: 'ok' }),
    ],
    NOW
  )
  assert.equal(catalog.length, 1)
  assert.deepEqual(catalog[0].conversations.map((c) => c.id), ['ok'])
})

test('filter is a case-insensitive substring, empty query keeps everything', () => {
  const catalog = buildReopenCatalog(
    [thread({ id: 'a', project: 'portfolio-tracker' }), thread({ id: 'b', project: 'bot-crossing' })],
    NOW
  )
  assert.equal(filterReopenCatalog(catalog, '').length, 2)
  assert.deepEqual(filterReopenCatalog(catalog, 'CROSS').map((r) => r.name), ['bot-crossing'])
  assert.deepEqual(filterReopenCatalog(catalog, '  track ').map((r) => r.name), ['portfolio-tracker'])
  assert.equal(filterReopenCatalog(catalog, 'nope').length, 0)
})
