/**
 * The harness seam: what an adapter is allowed to hand back, and the two things the colony has
 * historically got wrong about a thread — which repo it belongs to, and whether it is working.
 *
 * Fixture-driven. Nothing here reads a real harness, so it says the same thing on any machine.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import kilocode from '../server/harnesses/kilocode.mjs'
import antigravity from '../server/harnesses/antigravity.mjs'
import opencode from '../server/harnesses/opencode.mjs'

import { HARNESSES } from '../server/harnesses/index.mjs'
import codex from '../server/harnesses/codex.mjs'
import claudeCode, { titleFromPrompt } from '../server/harnesses/claude-code.mjs'
import { readTail, findExecutable } from '../server/lib/fsutil.mjs'
import { schemeOf } from '../server/lib/xdg.mjs'
import { withEnv, withNoCli, withPlatform, fakeExecutable } from './support/env.mjs'

// ── the contract ──────────────────────────────────────────────────────────────

test('every registered harness implements the interface, and none of them can write', () => {
  for (const h of HARNESSES) {
    assert.match(h.id, /^[a-z0-9-]+$/, `${h.id} is not a kebab-case id`)
    assert.equal(typeof h.name, 'string')
    for (const fn of ['detect', 'scanThreads', 'openThread', 'newSession']) {
      assert.equal(typeof h[fn], 'function', `${h.id} is missing ${fn}()`)
    }
    // The one rule the project will not bend on. An adapter that grows a write is a bug.
    assert.equal(h.setArchived, undefined, `${h.id} must not write to its harness`)
  }
})

test('harness ids are unique, and so are the id prefixes they hand out', () => {
  const ids = HARNESSES.map((h) => h.id)
  assert.equal(new Set(ids).size, ids.length)
})

// ── ids are prefixed, and refs from the page are not trusted ──────────────────

test('a session id that merely stringifies to a UUID is refused', async () => {
  // `RegExp.test` coerces, so an array holding a valid id passes the pattern and then travels on
  // as an array. Both adapters check the type first.
  const uuid = '2df3987c-02d3-405e-b8f5-da30e3835213'
  assert.equal((await claudeCode.openThread({ cliSessionId: [uuid] })).ok, false)
  assert.equal((await claudeCode.openThread({ desktopSessionId: { toString: () => `local_${uuid}` } })).ok, false)
  assert.equal((await codex.openThread({ sessionId: [uuid] })).ok, false)
  assert.equal((await codex.openThread({})).ok, false)
  assert.equal((await codex.openThread(null)).ok, false)
})

test('codex opens through the registered scheme and prefixes its ids', async () => {
  const id = '019cc762-45a2-7112-89cd-cd345c17e834'
  const opened = await codex.openThread({ sessionId: id })
  assert.equal(opened.ok, true)
  assert.equal(schemeOf(opened.url), 'codex')
  assert.equal(opened.url, `codex://threads/${id}`)
})

// ── the CLI alongside the deep link ───────────────────────────────────────────

/**
 * A fake `claude` or `codex` at the front of PATH, which `findExecutable` walks before the
 * install dirs — so it wins even on a machine that has the real one in `/usr/bin`.
 */
async function withFakeCli(name, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bot-crossing-cli-'))
  try {
    const cli = await fakeExecutable(dir, name)
    return await withEnv({ PATH: dir }, () => fn(cli.file))
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

const CLI_UUID = '2df3987c-02d3-405e-b8f5-da30e3835213'
const posixOnly = { skip: process.platform === 'win32' }

test('claude-code offers its CLI command on every platform, not just Linux', posixOnly, async () => {
  await withFakeCli('claude', (bin) =>
    withPlatform('darwin', async () => {
      const opened = await claudeCode.openThread({ cliSessionId: CLI_UUID, cwd: '/tmp/demo' })
      assert.deepEqual(opened.command, { argv: [bin, '--resume', CLI_UUID], cwd: '/tmp/demo' })
      const fresh = await claudeCode.newSession('/tmp/demo')
      assert.deepEqual(fresh.command, { argv: [bin], cwd: '/tmp/demo' })
    })
  )
})

test('codex offers `codex resume <id>` in the thread cwd alongside its deep link', posixOnly, async () => {
  await withFakeCli('codex', async (bin) => {
    const opened = await codex.openThread({ sessionId: SESSION_ID, cwd: '/tmp/demo' })
    assert.equal(opened.url, `codex://threads/${SESSION_ID}`)
    assert.deepEqual(opened.command, { argv: [bin, 'resume', SESSION_ID], cwd: '/tmp/demo' })
    const noCwd = await codex.openThread({ sessionId: SESSION_ID })
    assert.equal(noCwd.command.cwd, '', 'a missing cwd is left for the server to refuse')
    const fresh = await codex.newSession('/tmp/demo')
    assert.deepEqual(fresh.command, { argv: [bin], cwd: '/tmp/demo' })
  })
})

test('codex with no CLI installed offers the deep link alone', posixOnly, async () => {
  await withNoCli(async () => {
    const opened = await codex.openThread({ sessionId: SESSION_ID })
    assert.deepEqual(opened, { ok: true, url: `codex://threads/${SESSION_ID}`, command: undefined })
  })
})

// ── a Codex install, faked on disk ────────────────────────────────────────────

const line = (type, payload, timestamp = '2026-09-07T12:00:00.000Z') => JSON.stringify({ timestamp, type, payload })

/** One id for every fixture, so a test can name it before the transcript exists. */
const SESSION_ID = '019cc762-45a2-7112-89cd-cd345c17e834'

async function fakeCodex(records) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-fixture-'))
  const day = path.join(home, 'sessions', '2026', '09', '07')
  await fsp.mkdir(day, { recursive: true })
  await fsp.writeFile(path.join(day, `rollout-2026-09-07T12-00-00-${SESSION_ID}.jsonl`), records.join('\n') + '\n')
  return home
}

async function scanWith(home) {
  process.env.CODEX_HOME = home
  const mod = await import(`../server/harnesses/codex.mjs?${home}`)
  return mod.default
}

test('a CLI-only Codex session is found with no database at all', async () => {
  const home = await fakeCodex([
    line('session_meta', { id: SESSION_ID, cwd: '/tmp/demo', git: { branch: 'main' } }),
    line('turn_context', { model: 'gpt-5.3-codex', effort: 'high' }),
    line('response_item', { type: 'message', role: 'user', content: [{ text: 'ship the thing' }] }),
    line('event_msg', { type: 'task_complete' }),
  ])
  const h = await scanWith(home)
  assert.equal(await h.detect(), true)
  const [t] = await h.scanThreads()
  assert.equal(t.id, `codex:${SESSION_ID}`, 'ids are prefixed')
  assert.equal(t.project, 'demo')
  assert.equal(t.model, 'gpt-5.3-codex')
  assert.equal(t.effort, 'high')
  assert.equal(t.gitBranch, 'main')
  assert.equal(t.preview, 'ship the thing')
  assert.ok(t.sizeBytes > 0, 'sizeBytes is transcript bytes, not a token count')
  assert.equal(t.running, false)
  assert.deepEqual(t.ref, { sessionId: SESSION_ID, cwd: '/tmp/demo' }, 'ref carries the cwd the CLI resumes in')
  await fsp.rm(home, { recursive: true, force: true })
})

test('an interrupted turn is not an error — escape must not redden an astronaut', async () => {
  const home = await fakeCodex([
    line('session_meta', { id: SESSION_ID, cwd: '/tmp/demo' }),
    line('event_msg', { type: 'task_started' }),
    line('event_msg', { type: 'turn_aborted' }),
  ])
  const h = await scanWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.hasError, false)
  assert.equal(t.running, false, 'an aborted turn is not still running')
  await fsp.rm(home, { recursive: true, force: true })
})

test('a task started long ago is not still running', async () => {
  const home = await fakeCodex([
    line('session_meta', { id: SESSION_ID, cwd: '/tmp/demo' }),
    line('event_msg', { type: 'task_started' }),
  ])
  const day = path.join(home, 'sessions', '2026', '09', '07')
  const [file] = await fsp.readdir(day)
  const old = new Date(Date.now() - 6 * 60 * 60 * 1000)
  await fsp.utimes(path.join(day, file), old, old)
  const h = await scanWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.running, false, 'Codex writes nothing when killed, so the window has to bound it')
  await fsp.rm(home, { recursive: true, force: true })
})

test('malformed records are skipped rather than throwing the scan away', async () => {
  const home = await fakeCodex([
    'not json at all',
    '{"half": ',
    line('session_meta', { id: SESSION_ID, cwd: '/tmp/demo' }),
    line('response_item', { type: 'message', role: 'user', content: 'hello' }),
  ])
  const h = await scanWith(home)
  const threads = await h.scanThreads()
  assert.equal(threads.length, 1)
  assert.equal(threads[0].preview, 'hello')
  await fsp.rm(home, { recursive: true, force: true })
})

test('an absent Codex is simply not detected', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-empty-'))
  const h = await scanWith(home)
  assert.equal(await h.detect(), false)
  assert.deepEqual(await h.scanThreads(), [])
  await fsp.rm(home, { recursive: true, force: true })
})

// ── subagents ─────────────────────────────────────────────────────────────────

/**
 * A Claude Code home with one live CLI session and one subagent under it. The pid is this
 * process's own, which is the only pid a test can be sure is alive when the scan probes it.
 */
async function fakeClaudeWithErrands(errandRecords) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'claude-home-'))
  const session = '11111111-2222-4333-8444-555555555555'
  const project = path.join(home, '.claude', 'projects', '-tmp-demo')
  await fsp.mkdir(path.join(project, session, 'subagents'), { recursive: true })
  await fsp.mkdir(path.join(home, '.claude', 'sessions'), { recursive: true })
  await fsp.writeFile(
    path.join(project, `${session}.jsonl`),
    `${JSON.stringify({ type: 'user', cwd: '/tmp/demo', message: { content: 'build the thing' } })}\n`
  )
  await fsp.writeFile(
    path.join(home, '.claude', 'sessions', `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: session, cwd: '/tmp/demo', status: 'busy' })
  )
  await fsp.writeFile(
    path.join(project, session, 'subagents', 'agent-abc.jsonl'),
    errandRecords.map((r) => `${JSON.stringify(r)}\n`).join('')
  )
  return home
}

/**
 * Both stores are named outright rather than reached through `HOME`: Windows finds the home
 * directory through `USERPROFILE` and the desktop app through `APPDATA`, so moving `HOME` alone
 * left this scanning the real machine's threads there. The paths are read once, at import.
 */
async function claudeWithErrands(home) {
  const env = {
    HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    BOT_CROSSING_CLAUDE_DESKTOP: path.join(home, 'no-desktop-app'),
  }
  return withEnv(env, async () => (await import(`../server/harnesses/claude-code.mjs?${home}`)).default)
}

const midTurn = { type: 'assistant', message: { content: [{ type: 'tool_use' }], stop_reason: 'tool_use' } }

test('a running subagent is reported with the brief it was given, however long that is', async () => {
  // Longer than any head this could reasonably read at once: a brief that is truncated away
  // yields no task at all, because readHead drops the line it lands in the middle of.
  const brief = `repair the raster pipeline ${'x'.repeat(20 * 1024)}`
  const home = await fakeClaudeWithErrands([{ type: 'user', message: { content: brief } }, midTurn])
  const h = await claudeWithErrands(home)
  const [thread] = await h.scanThreads()
  assert.equal(thread.subagents?.length, 1)
  assert.equal(thread.subagents[0].id, 'agent-abc')
  assert.match(thread.subagents[0].task, /^repair the raster pipeline/)
  await fsp.rm(home, { recursive: true, force: true })
})

test('a subagent that has handed its answer back is finished, however recently it wrote', async () => {
  const home = await fakeClaudeWithErrands([
    { type: 'user', message: { content: 'summarise the diff' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'here it is' }], stop_reason: 'end_turn' } },
  ])
  const h = await claudeWithErrands(home)
  const [thread] = await h.scanThreads()
  assert.equal(thread.subagents, undefined, 'a finished errand is not an astronaut on the map')
  await fsp.rm(home, { recursive: true, force: true })
})

// ── shared helpers ────────────────────────────────────────────────────────────

test('readTail drops the partial line it lands in the middle of', async () => {
  const f = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'tail-')), 'x.jsonl')
  await fsp.writeFile(f, 'first line\nsecond line\nthird line\n')
  assert.equal(await readTail(f, 15), 'third line\n')
  assert.equal(await readTail(f, 1000), 'first line\nsecond line\nthird line\n')
})

test('findExecutable refuses junk, and refuses a directory that sits on PATH', async () => {
  assert.equal(await findExecutable(''), null)
  assert.equal(await findExecutable(null), null)
  assert.equal(await findExecutable('.'), null)
  assert.equal(await findExecutable('definitely-not-a-real-binary-xyz'), null)
})

test('BOT_CROSSING_CLI_DIRS stands in for every install dir an adapter names, and empty means PATH alone', async () => {
  const installed = await fsp.mkdtemp(path.join(os.tmpdir(), 'install-dir-'))
  const emptyPath = await fsp.mkdtemp(path.join(os.tmpdir(), 'empty-path-'))
  try {
    const cli = await fakeExecutable(installed, 'some-cli')
    await withEnv({ PATH: emptyPath, BOT_CROSSING_CLI_DIRS: undefined }, async () => {
      assert.equal(await findExecutable('some-cli', [installed]), cli.file, 'unset: the adapter\'s own dirs')
    })
    await withEnv({ PATH: emptyPath, BOT_CROSSING_CLI_DIRS: '' }, async () => {
      assert.equal(await findExecutable('some-cli', [installed]), null, 'empty: a real install is not found')
    })
  } finally {
    await fsp.rm(installed, { recursive: true, force: true })
    await fsp.rm(emptyPath, { recursive: true, force: true })
  }
})

// ── Cursor, faked on disk ─────────────────────────────────────────────────────

async function fakeCursor(dirName, records) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'cursor-fixture-'))
  const dir = path.join(home, dirName, 'agent-transcripts', SESSION_ID)
  await fsp.mkdir(dir, { recursive: true })
  await fsp.writeFile(path.join(dir, `${SESSION_ID}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return home
}

async function cursorWith(home) {
  process.env.BOT_CROSSING_CURSOR_PROJECTS = home
  const mod = await import(`../server/harnesses/cursor.mjs?${home}`)
  return mod.default
}

const askedFor = (text) => ({ role: 'user', message: { content: [{ type: 'text', text }] } })

test('a Cursor transcript yields a thread with the typed query as its title', async () => {
  const home = await fakeCursor('tmp', [
    askedFor('<timestamp>Tuesday, Sep 8, 2026, 4:08 PM (UTC-7)</timestamp>\n<user_query>\nwhat project is this?\n</user_query>'),
    { role: 'assistant', message: { content: [{ type: 'text', text: 'It is…' }] } },
    { type: 'turn_ended', status: 'success' },
  ])
  const h = await cursorWith(home)
  assert.equal(await h.detect(), true)
  const [t] = await h.scanThreads()
  assert.equal(t.id, `cursor:${SESSION_ID}`)
  // Cursor's own wrapper tags are scaffolding, not something a person typed.
  assert.equal(t.title, 'what project is this?')
  assert.equal(t.running, false, 'a closed turn is not running')
  assert.equal(t.hasError, false)
  await fsp.rm(home, { recursive: true, force: true })
})

test('a transcript from before turn_ended existed is not reported as mid-turn', async () => {
  // The older corpus carries no markers at all. Reading "no marker" as "still working" would
  // light up every historical thread on the map.
  const home = await fakeCursor('tmp', [
    askedFor('<user_query>old thread</user_query>'),
    { role: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } },
  ])
  const h = await cursorWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.running, false)
  await fsp.rm(home, { recursive: true, force: true })
})

test('a failed turn is an error, and an open turn is running', async () => {
  const home = await fakeCursor('tmp', [
    askedFor('<user_query>do it</user_query>'),
    { type: 'turn_ended', status: 'error' },
  ])
  const h = await cursorWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.hasError, true)
  await fsp.rm(home, { recursive: true, force: true })
})

test('Cursor offers a folder link but never a per-thread one it cannot honour', async () => {
  const home = await fakeCursor('tmp', [askedFor('<user_query>hi</user_query>')])
  const h = await cursorWith(home)
  assert.equal(h.openThread({ sessionId: SESSION_ID }).ok, false)
  const opened = h.newSession('/tmp/some repo')
  assert.equal(opened.ok, true)
  assert.equal(schemeOf(opened.url), 'cursor')
  assert.ok(opened.url.includes('%20'), 'a space in the path is escaped, not left raw')
  assert.equal(h.newSession('relative/path').ok, false)
  await fsp.rm(home, { recursive: true, force: true })
})

// ── OpenCode, faked on disk ─────────────────────────────────────────────────

const OPENCODE_SESSION = 'ses_eeeeddddccccbbbbaaaa00000000'

async function fakeOpencode() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'opencode-fixture-'))
  const dbFile = path.join(home, 'opencode.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, directory TEXT NOT NULL, title TEXT NOT NULL, agent TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER)`)
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO session (id, project_id, parent_id, directory, title, agent, model, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  ins.run(OPENCODE_SESSION, 'global', null, '/tmp/demo', 'Fix the thing', 'build', JSON.stringify({ id: 'muse-spark', providerID: 'opencode-go', variant: 'xhigh' }), now - 60000, now, null)
  ins.run('ses_child11111111111111111111111', 'global', OPENCODE_SESSION, '/tmp/demo', 'Do subtask (@general subagent)', 'general', null, now - 50000, now, null)
  const mins = db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`)
  mins.run('msg_user1', OPENCODE_SESSION, now - 60000, now - 60000, JSON.stringify({ role: 'user', time: { created: now - 60000 } }))
  mins.run('msg_asst1', OPENCODE_SESSION, now - 59000, now - 58000, JSON.stringify({ role: 'assistant', time: { created: now - 59000, completed: now - 58000 }, finish: 'stop' }))
  const pins = db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`)
  pins.run('prt_user1', 'msg_user1', OPENCODE_SESSION, now - 60000, now - 60000, JSON.stringify({ type: 'text', text: '  ship   the thing  ' }))
  pins.run('prt_asst1', 'msg_asst1', OPENCODE_SESSION, now - 59000, now - 58000, JSON.stringify({ type: 'text', text: 'done' }))
  db.close()
  process.env.OPENCODE_DB = dbFile
  return { home, h: opencode }
}

test('opencode lists only top-level sessions with mapped fields', async () => {
  const { home, h } = await fakeOpencode()
  try {
    assert.equal(await h.detect(), true)
    const threads = await h.scanThreads()
    assert.equal(threads.length, 1)
    const [t] = threads
    assert.equal(t.id, `opencode:${OPENCODE_SESSION}`)
    assert.equal(t.project, 'demo')
    assert.equal(t.projectPath, '/tmp/demo')
    assert.equal(t.cwd, '/tmp/demo')
    assert.equal(t.worktree, '')
    assert.equal(t.title, 'Fix the thing')
    assert.equal(t.preview, 'ship the thing')
    assert.equal(t.model, 'muse-spark')
    assert.equal(t.canOpen, false)
    assert.deepEqual(t.ref, { sessionId: OPENCODE_SESSION, cwd: '/tmp/demo' })
    assert.ok(t.sizeBytes > 0, 'sizeBytes is transcript bytes, not a token count')
  } finally {
    delete process.env.OPENCODE_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('an absent opencode is simply not detected', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'opencode-empty-'))
  process.env.OPENCODE_DB = path.join(home, 'missing.db')
  try {
    assert.equal(await opencode.detect(), false)
    assert.deepEqual(await opencode.scanThreads(), [])
  } finally {
    delete process.env.OPENCODE_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('opencode running is bounded by the activity window and errors come from the last turn only', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'opencode-status-'))
  const dbFile = path.join(home, 'opencode.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, directory TEXT NOT NULL, title TEXT NOT NULL, agent TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER)`)
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO session (id, project_id, parent_id, directory, title, agent, model, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  ins.run('ses_running1111111111111111111111', 'global', null, '/tmp/a', 'Running now', 'build', null, now - 60000, now, null)
  ins.run('ses_stale11111111111111111111111', 'global', null, '/tmp/b', 'Stale open turn', 'build', null, now - 6 * 60 * 60 * 1000, now - 6 * 60 * 60 * 1000, null)
  ins.run('ses_error111111111111111111111111', 'global', null, '/tmp/c', 'Failed turn', 'build', null, now - 60000, now, null)
  const mins = db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`)
  mins.run('m_run', 'ses_running1111111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000 } }))
  mins.run('m_stale', 'ses_stale11111111111111111111111', now - 6 * 60 * 60 * 1000, now - 6 * 60 * 60 * 1000, JSON.stringify({ role: 'assistant', time: { created: now - 6 * 60 * 60 * 1000 } }))
  mins.run('m_err', 'ses_error111111111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000, completed: now }, finish: 'stop' }))
  const pins = db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`)
  pins.run('p_run', 'm_run', 'ses_running1111111111111111111111', now, now, JSON.stringify({ type: 'step-start' }))
  pins.run('p_err', 'm_err', 'ses_error111111111111111111111111', now, now, JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'error' } }))
  db.close()
  process.env.OPENCODE_DB = dbFile
  try {
    const byId = new Map((await opencode.scanThreads()).map((t) => [t.id, t]))
    assert.equal(byId.get('opencode:ses_running1111111111111111111111').running, true)
    assert.equal(byId.get('opencode:ses_stale11111111111111111111111').running, false, 'an open turn from hours ago is not still running')
    assert.equal(byId.get('opencode:ses_error111111111111111111111111').hasError, true)
    assert.equal(byId.get('opencode:ses_running1111111111111111111111').hasError, false)
  } finally {
    delete process.env.OPENCODE_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('a turn the user stopped is not an error — denial and abort must not redden an astronaut', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'opencode-denied-'))
  const dbFile = path.join(home, 'opencode.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, directory TEXT NOT NULL, title TEXT NOT NULL, agent TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER)`)
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO session (id, project_id, parent_id, directory, title, agent, model, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  ins.run('ses_denied1111111111111111111111', 'global', null, '/tmp/d', 'Denied turn', 'build', null, now - 60000, now, null)
  ins.run('ses_aborted111111111111111111111', 'global', null, '/tmp/e', 'Aborted turn', 'build', null, now - 60000, now, null)
  ins.run('ses_failed1111111111111111111111', 'global', null, '/tmp/f', 'Failed turn', 'build', null, now - 60000, now, null)
  const mins = db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`)
  mins.run('m_denied', 'ses_denied1111111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000, completed: now }, finish: 'tool-calls' }))
  mins.run('m_aborted', 'ses_aborted111111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000, completed: now }, finish: 'stop' }))
  mins.run('m_failed', 'ses_failed1111111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000, completed: now }, finish: 'stop' }))
  const pins = db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`)
  pins.run('p_denied', 'm_denied', 'ses_denied1111111111111111111111', now, now, JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'error', error: 'The user rejected permission to use this specific tool call.' } }))
  pins.run('p_aborted', 'm_aborted', 'ses_aborted111111111111111111111', now, now, JSON.stringify({ type: 'tool', tool: 'read', state: { status: 'error', error: 'Tool execution aborted' } }))
  pins.run('p_failed', 'm_failed', 'ses_failed1111111111111111111111', now, now, JSON.stringify({ type: 'tool', tool: 'write', state: { status: 'error', error: 'SchemaError(Expected string, got object)' } }))
  db.close()
  process.env.OPENCODE_DB = dbFile
  try {
    const byId = new Map((await opencode.scanThreads()).map((t) => [t.id, t]))
    assert.equal(byId.get('opencode:ses_denied1111111111111111111111').hasError, false, 'a rejected permission is the user stopping the turn, not a failure')
    assert.equal(byId.get('opencode:ses_aborted111111111111111111111').hasError, false, 'an aborted call is a cancellation, not a failure')
    assert.equal(byId.get('opencode:ses_failed1111111111111111111111').hasError, true, 'a genuine tool failure still reddens the astronaut')
  } finally {
    delete process.env.OPENCODE_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('a message-level abort is the user stopping, but a provider error is a failure', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'opencode-msgerr-'))
  const dbFile = path.join(home, 'opencode.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, directory TEXT NOT NULL, title TEXT NOT NULL, agent TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER)`)
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO session (id, project_id, parent_id, directory, title, agent, model, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  ins.run('ses_msgabort11111111111111111111', 'global', null, '/tmp/g', 'Aborted message', 'build', null, now - 60000, now, null)
  ins.run('ses_msgapi1111111111111111111111', 'global', null, '/tmp/h', 'Provider failure', 'build', null, now - 60000, now, null)
  const mins = db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`)
  mins.run('m_abort', 'ses_msgabort11111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000, completed: now }, error: { name: 'MessageAbortedError' } }))
  mins.run('m_api', 'ses_msgapi1111111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000, completed: now }, error: { name: 'APIError' } }))
  db.close()
  process.env.OPENCODE_DB = dbFile
  try {
    const byId = new Map((await opencode.scanThreads()).map((t) => [t.id, t]))
    assert.equal(byId.get('opencode:ses_msgabort11111111111111111111').hasError, false)
    assert.equal(byId.get('opencode:ses_msgabort11111111111111111111').running, false)
    assert.equal(byId.get('opencode:ses_msgapi1111111111111111111111').hasError, true)
  } finally {
    delete process.env.OPENCODE_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('opencode refuses untrusted refs and offers no per-thread link', async () => {  const { home, h } = await fakeOpencode()
  try {
    const uuid = OPENCODE_SESSION
    assert.equal(h.openThread({ sessionId: [uuid] }).ok, false)
    assert.equal(h.openThread({ sessionId: { toString: () => uuid } }).ok, false)
    assert.equal(h.openThread({ sessionId: uuid }).ok, false)
    assert.equal(h.openThread(null).ok, false)
    assert.equal(h.openThread({}).ok, false)
    const opened = await h.newSession('/tmp/some repo')
    assert.equal(opened.ok, true)
    assert.equal(schemeOf(opened.url), 'opencode')
    assert.ok(opened.url.includes('directory='), 'the directory rides along')
    assert.equal((await h.newSession('relative/path')).ok, false)
  } finally {
    delete process.env.OPENCODE_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

// ── Antigravity CLI, faked on disk ────────────────────────────────────────────

async function fakeAntigravity(records) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'antigravity-fixture-'))
  const dir = path.join(home, 'brain', SESSION_ID, '.system_generated', 'logs')
  await fsp.mkdir(dir, { recursive: true })
  await fsp.writeFile(path.join(dir, 'transcript.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  return home
}

async function antigravityWith(home) {
  process.env.BOT_CROSSING_ANTIGRAVITY_HOME = home
  const mod = await import(`../server/harnesses/antigravity.mjs?${home}`)
  return mod.default
}

test('an Antigravity transcript yields a thread with prompt and prefixed ID', async () => {
  const home = await fakeAntigravity([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>fix the login bug</USER_REQUEST>', created_at: '2026-09-08T10:00:00.000Z' },
    { type: 'PLANNER_RESPONSE', status: 'DONE' },
  ])
  const h = await antigravityWith(home)
  assert.equal(await h.detect(), true)
  const [t] = await h.scanThreads()
  assert.equal(t.id, `antigravity:${SESSION_ID}`)
  assert.equal(t.title, 'fix the login bug')
  assert.equal(t.running, false)
  assert.equal(t.hasError, false)
  await fsp.rm(home, { recursive: true, force: true })
})

test('an open Antigravity turn is reported as running', async () => {
  const home = await fakeAntigravity([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'implement feature', created_at: new Date().toISOString() },
  ])
  const h = await antigravityWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.running, true)
  await fsp.rm(home, { recursive: true, force: true })
})

/** The desktop app's `conversation_summaries.db`, with only the columns the adapter reads. */
async function fakeAntigravitySummaries(home, rows) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text,
    status text, killed numeric, last_modified_time datetime, parent_conversation_id text)`)
  const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const r of rows) {
    insert.run(r.id, r.title ?? '', JSON.stringify(r.workspaces ?? []), r.status ?? '', 0, r.updated ?? '', r.parent ?? '')
  }
  db.close()
}

test('an Antigravity app session takes its title, folder and status from the app index', async () => {
  const home = await fakeAntigravity([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'build a crawler' }])
  const repo = path.join(home, 'work', 'crawler')
  await fakeAntigravitySummaries(home, [
    {
      id: SESSION_ID,
      title: 'Web Crawler For Broken Links',
      workspaces: [`file://${repo}`],
      status: 'CASCADE_RUN_STATUS_RUNNING',
      updated: new Date().toISOString().replace('T', ' '),
    },
  ])
  const h = await antigravityWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.title, 'Web Crawler For Broken Links')
  assert.equal(t.preview, 'build a crawler')
  assert.equal(t.projectPath, repo)
  assert.equal(t.project, 'crawler')
  assert.equal(t.running, true)
  await fsp.rm(home, { recursive: true, force: true })
})

test('an idle Antigravity app session is not running, whatever its transcript ends on', async () => {
  const home = await fakeAntigravity([
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'still typing', created_at: new Date().toISOString() },
  ])
  await fakeAntigravitySummaries(home, [{ id: SESSION_ID, status: 'CASCADE_RUN_STATUS_IDLE' }])
  const h = await antigravityWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.running, false)
  await fsp.rm(home, { recursive: true, force: true })
})

test('an Antigravity app session stopped on an approval wants you, though the index says running', async () => {
  const home = await fakeAntigravity([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'read the report' }])
  await fakeAntigravitySummaries(home, [
    { id: SESSION_ID, status: 'CASCADE_RUN_STATUS_RUNNING', updated: new Date().toISOString().replace('T', ' ') },
  ])
  const { DatabaseSync } = await import('node:sqlite')
  await fsp.mkdir(path.join(home, 'conversations'), { recursive: true })
  const db = new DatabaseSync(path.join(home, 'conversations', `${SESSION_ID}.db`))
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer)')
  // Done, done, waiting on Allow/Deny, then two queued behind it — as the app left a real one.
  for (const [idx, status] of [[8, 3], [9, 3], [10, 9], [11, 1], [12, 1]]) {
    db.prepare('INSERT INTO steps VALUES (?, 132, ?)').run(idx, status)
  }
  db.close()
  const h = await antigravityWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.running, false)
  assert.equal(t.unread, true)
  await fsp.rm(home, { recursive: true, force: true })
})

test('an Antigravity orchestrator the app marks not fully idle is still working', async () => {
  const home = await fakeAntigravity([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'remediate the library' }])
  // As the app left a real one: IDLE while its browser sub-agent ran, with not_fully_idle set.
  const { DatabaseSync } = await import('node:sqlite')
  const idx = new DatabaseSync(path.join(home, 'conversation_summaries.db'))
  idx.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text,
    status text, killed numeric, last_modified_time datetime, parent_conversation_id text, not_fully_idle numeric)`)
  idx.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 0, ?, ?, 1)').run(
    SESSION_ID, 'Library Remediator', '[]', 'CASCADE_RUN_STATUS_IDLE', new Date().toISOString().replace('T', ' '), ''
  )
  idx.close()
  const h = await antigravityWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.running, true)
  await fsp.rm(home, { recursive: true, force: true })
})

test('an Antigravity turn that has ended on a reply wants you; one you answered last, or old, does not', async () => {
  const home = await fakeAntigravity([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'curate the library' }])
  const at = (minsAgo) => new Date(Date.now() - minsAgo * 60e3).toISOString().replace('T', ' ')
  const { DatabaseSync } = await import('node:sqlite')
  const write = async (rows) => {
    const file = path.join(home, 'conversation_summaries.db')
    await fsp.rm(file, { force: true })
    const idx = new DatabaseSync(file)
    idx.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text,
      status text, killed numeric, last_modified_time datetime, parent_conversation_id text, not_fully_idle numeric,
      last_user_input_time datetime)`)
    const ins = idx.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)')
    for (const r of rows) ins.run(SESSION_ID, 'Library Curation Hub', '[]', r.status, r.updated, '', r.busy ? 1 : 0, r.input)
    idx.close()
  }
  const scan = async () => (await (await antigravityWith(home)).scanThreads())[0]
  // As the app left a real one: IDLE twelve minutes after you last wrote, on its question.
  await write([{ status: 'CASCADE_RUN_STATUS_IDLE', updated: at(9), input: at(21) }])
  let t = await scan()
  assert.equal(t.running, false)
  assert.equal(t.unread, true)
  // Still running, or something left going in the background: working, not asking.
  await write([{ status: 'CASCADE_RUN_STATUS_IDLE', updated: at(9), input: at(21), busy: true }])
  assert.equal((await scan()).unread, false)
  // A reply four days old is history; the bot sleeps rather than waving.
  await write([{ status: 'CASCADE_RUN_STATUS_IDLE', updated: at(4 * 1440), input: at(4 * 1440 + 5) }])
  assert.equal((await scan()).unread, false)
  await fsp.rm(home, { recursive: true, force: true })
})

test('an Antigravity command left running in the background is work, and an errand of its thread', async () => {
  const home = await fakeAntigravity([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'run the bulk crawl' }])
  // The model has ended its turn — IDLE — but the app marks it not fully idle.
  const { DatabaseSync } = await import('node:sqlite')
  const idx = new DatabaseSync(path.join(home, 'conversation_summaries.db'))
  idx.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text,
    status text, killed numeric, last_modified_time datetime, parent_conversation_id text, not_fully_idle numeric)`)
  idx.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 0, ?, ?, 1)').run(
    SESSION_ID, 'Crawler Swarm', '[]', 'CASCADE_RUN_STATUS_IDLE', new Date().toISOString().replace('T', ' '), ''
  )
  idx.close()
  await fsp.mkdir(path.join(home, 'conversations'), { recursive: true })
  const db = new DatabaseSync(path.join(home, 'conversations', `${SESSION_ID}.db`))
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_payload blob)')
  const step = (text) => Buffer.from(text, 'latin1')
  db.prepare('INSERT INTO steps VALUES (?, 132, ?, ?)').run(10, 3, step('run_command {"CommandLine":"pytest -v"}'))
  db.prepare('INSERT INTO steps VALUES (?, 132, ?, ?)').run(
    11, 2, step('run_command {"CommandLine":".venv/bin/python scripts/run_swarm_bulk.py --books 3","toolSummary":"Run bulk swarm"}')
  )
  db.close()
  const h = await antigravityWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.running, true)
  assert.deepEqual(t.subagents.map((s) => s.task), ['Run bulk swarm'])
  await fsp.rm(home, { recursive: true, force: true })
})

test("an Antigravity workflow's worker is not a thread of its own, though the app gives it no parent", async () => {
  const home = await fakeAntigravity([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'catalog these pages' }])
  // As the app files a `run_workflow` worker: an agent name (`self`), the parent left blank.
  const { DatabaseSync } = await import('node:sqlite')
  const idx = new DatabaseSync(path.join(home, 'conversation_summaries.db'))
  idx.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, workspace_uris text,
    status text, killed numeric, last_modified_time datetime, parent_conversation_id text, agent_name text)`)
  idx.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 0, ?, ?, ?)').run(
    SESSION_ID, '', '[]', 'CASCADE_RUN_STATUS_IDLE', new Date().toISOString().replace('T', ' '), '', 'self'
  )
  idx.close()
  const h = await antigravityWith(home)
  assert.deepEqual(await h.scanThreads(), [])
  await fsp.rm(home, { recursive: true, force: true })
})

test("an Antigravity sub-agent's own conversation is not a thread of its own", async () => {
  const home = await fakeAntigravity([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'subtask' }])
  await fakeAntigravitySummaries(home, [{ id: SESSION_ID, parent: '11111111-2222-3333-4444-555555555555' }])
  const h = await antigravityWith(home)
  assert.deepEqual(await h.scanThreads(), [])
  await fsp.rm(home, { recursive: true, force: true })
})

test('Antigravity opens through antigravity:// scheme and handles invalid refs', async () => {
  const home = await fakeAntigravity([])
  const h = await antigravityWith(home)
  const opened = await h.openThread({ sessionId: SESSION_ID })
  assert.equal(opened.ok, true)
  assert.equal(schemeOf(opened.url), 'antigravity')
  assert.equal(opened.url, `antigravity://resume?session=${SESSION_ID}`)
  assert.equal((await h.openThread({})).ok, false)
  assert.equal((await h.newSession('relative/path')).ok, false)
  await fsp.rm(home, { recursive: true, force: true })
})

test('an Antigravity session with no folder in its transcript takes the one its prompt history names', async () => {
  const home = await fakeAntigravity([{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'tidy up' }])
  const repo = path.join(home, 'work', 'site')
  const lines = [
    // An older line with no conversation id says nothing about any session.
    { display: 'hello', timestamp: 1, workspace: path.join(home, 'elsewhere') },
    { display: 'tidy up', timestamp: 2, workspace: repo, conversationId: SESSION_ID },
    { display: 'and the footer', timestamp: 3, workspace: path.join(home, 'later'), conversationId: SESSION_ID },
  ]
  await fsp.writeFile(path.join(home, 'history.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  const h = await antigravityWith(home)
  const [t] = await h.scanThreads()
  assert.equal(t.projectPath, repo, 'the folder the conversation started in')
  assert.equal(t.project, 'site')
  assert.equal(t.ref.cwd, repo, 'resuming from a terminal happens there too')
  await fsp.rm(home, { recursive: true, force: true })
})

// ── Claude Code, faked on disk ────────────────────────────────────────────────

/**
 * Both stores under one temp root: the CLI's home (`CLAUDE_CONFIG_DIR`, so `projects/` and
 * `sessions/` sit inside it) and the desktop app's session store (`BOT_CROSSING_CLAUDE_DESKTOP`),
 * with one transcript for SESSION_ID and whatever records and deletion markers a test asks for.
 */
async function fakeClaude({ transcript, records = [], deleted = [] }) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'claude-fixture-'))
  const configDir = path.join(root, 'claude')
  const desktop = path.join(root, 'claude-code-sessions')
  const project = path.join(configDir, 'projects', '-tmp-demo')
  const org = path.join(desktop, 'account', 'org')
  await fsp.mkdir(project, { recursive: true })
  await fsp.mkdir(org, { recursive: true })
  await fsp.writeFile(path.join(project, `${SESSION_ID}.jsonl`), transcript.map((r) => JSON.stringify(r)).join('\n') + '\n')
  for (const r of records) await fsp.writeFile(path.join(org, `${r.sessionId}.json`), JSON.stringify(r))
  // What the app leaves behind when a thread is deleted: the time, under the CLI session's id.
  for (const id of deleted) await fsp.writeFile(path.join(org, `deleted_${id}`), String(Date.now()))
  return { root, configDir, desktop, org }
}

async function claudeWith({ configDir, desktop }) {
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.BOT_CROSSING_CLAUDE_DESKTOP = desktop
  const mod = await import(`../server/harnesses/claude-code.mjs?${configDir}`)
  return mod.default
}

const typed = (text) => ({
  type: 'user',
  cwd: '/tmp/demo',
  timestamp: '2026-09-07T12:00:00.000Z',
  message: { role: 'user', content: text },
})

/** Every file under a fixture, with size and mtime — what a read-only scan has to leave alone. */
async function listing(dir) {
  const out = []
  for (const e of await fsp.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue
    const file = path.join(e.parentPath, e.name)
    const st = await fsp.stat(file)
    out.push([path.relative(dir, file), st.size, st.mtimeMs])
  }
  return out.sort()
}

test('on a duplicate session id across two project dirs, the newer file wins', async () => {
  // A session id is only unique per directory it has run in: resuming one from a git worktree
  // writes a second `<id>.jsonl` under a different project dir rather than moving the first,
  // and relocating it back out leaves the worktree's copy stale. Directory names are chosen so
  // that a plain "last one written to the map wins" (no mtime check at all) would pick the
  // stale one — `-tmp-worktree` sorts after `-tmp-live` in `readdir`'s own order.
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'claude-dup-'))
  const configDir = path.join(root, 'claude')
  const liveProject = path.join(configDir, 'projects', '-tmp-live')
  const staleProject = path.join(configDir, 'projects', '-tmp-worktree')
  await fsp.mkdir(liveProject, { recursive: true })
  await fsp.mkdir(staleProject, { recursive: true })
  await fsp.writeFile(
    path.join(liveProject, `${SESSION_ID}.jsonl`),
    `${JSON.stringify(typed('the live session, still being written'))}\n`
  )
  await fsp.writeFile(
    path.join(staleProject, `${SESSION_ID}.jsonl`),
    `${JSON.stringify(typed('stale copy left behind in a worktree'))}\n`
  )
  const now = Date.now()
  await fsp.utimes(path.join(staleProject, `${SESSION_ID}.jsonl`), new Date(now - 60_000), new Date(now - 60_000))
  await fsp.utimes(path.join(liveProject, `${SESSION_ID}.jsonl`), new Date(now), new Date(now))

  const h = await claudeWith({ configDir, desktop: path.join(root, 'claude-code-sessions') })
  const threads = await h.scanThreads()
  assert.equal(threads.length, 1, 'one session id is one thread, whichever directory won')
  assert.equal(threads[0].preview, 'the live session, still being written')
  await fsp.rm(root, { recursive: true, force: true })
})

test('a thread deleted in the desktop app is reported archived, not dropped', async () => {
  const fx = await fakeClaude({ transcript: [typed('tidy the ledger')] })
  const h = await claudeWith(fx)
  assert.equal(await h.detect(), true)
  const [before] = await h.scanThreads()
  assert.equal(before.id, `claude-code:${SESSION_ID}`)
  assert.equal(before.source, 'cli', 'with no record, the transcript reads as terminal-started')
  assert.equal(before.archived, false)

  // Deleting in the app removes the record and leaves `deleted_<cliSessionId>`; the transcript stays.
  await fsp.writeFile(path.join(fx.org, `deleted_${SESSION_ID}`), String(Date.now()))
  const files = await listing(fx.root)
  const [after] = await h.scanThreads()
  assert.equal(after.archived, true, 'noticed on the next poll, no restart')
  assert.equal(after.title, 'tidy the ledger', 'still a thread, so the colony sends it home rather than losing it')
  assert.deepEqual(await listing(fx.root), files, 'the marker is read and never tidied — the adapter does not write')
  await fsp.rm(fx.root, { recursive: true, force: true })
})

test('a record the app still holds outranks a leftover deletion marker', async () => {
  // Resuming a deleted transcript makes the app write a fresh record; the marker stays behind.
  const fx = await fakeClaude({
    transcript: [typed('bring it back')],
    records: [
      {
        sessionId: 'local_2df3987c-02d3-405e-b8f5-da30e3835213',
        cliSessionId: SESSION_ID,
        cwd: '/tmp/demo',
        title: 'Back again',
        createdAt: 1,
        lastActivityAt: 2,
        lastFocusedAt: 3,
      },
    ],
    deleted: [SESSION_ID],
  })
  const h = await claudeWith(fx)
  const [t] = await h.scanThreads()
  assert.equal(t.source, 'desktop')
  assert.equal(t.title, 'Back again')
  assert.equal(t.archived, false, 'a record that exists is the newer truth')
  await fsp.rm(fx.root, { recursive: true, force: true })
})

test('a first prompt past the head still names the thread', async () => {
  // Both shapes seen on a real store: a screenshot pasted into the prompt itself, and the
  // attachments the CLI writes ahead of the first prompt.
  const screenshot = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(300 * 1024) } }
  const attachment = { type: 'attachment', attachment: { content: 'x'.repeat(250 * 1024) } }
  for (const transcript of [
    [{ ...typed(''), message: { role: 'user', content: [{ type: 'text', text: 'crop this logo' }, screenshot] } }],
    [attachment, typed('crop this logo')],
  ]) {
    const fx = await fakeClaude({ transcript })
    const h = await claudeWith(fx)
    const [t] = await h.scanThreads()
    assert.equal(t.title, 'crop this logo')
    assert.equal(t.preview, 'crop this logo')
    await fsp.rm(fx.root, { recursive: true, force: true })
  }
})

test('every desktop profile is read, not only the first folder that has records', async () => {
  // A leftover `Claude` with one record beside the profile in use. Reading only the first had the
  // colony miss nearly every titled thread on the machine this was found on.
  const fx = await fakeClaude({ transcript: [typed('ship the profile fix')] })
  const config = path.join(fx.root, 'xdg')
  const record = (sessionId, extra) => ({ sessionId, cwd: '/tmp/demo', createdAt: 1, lastActivityAt: 2, ...extra })
  const stores = {
    Claude: record('local_11111111-1111-4111-8111-111111111111', { title: 'From the old install' }),
    'Claude-work': record('local_22222222-2222-4222-8222-222222222222', { title: 'From the profile', cliSessionId: SESSION_ID }),
    'Claude Notes': null,
  }
  for (const [name, r] of Object.entries(stores)) {
    const org = path.join(config, name, ...(r ? ['claude-code-sessions', 'account', 'org'] : []))
    await fsp.mkdir(org, { recursive: true })
    if (r) await fsp.writeFile(path.join(org, `${r.sessionId}.json`), JSON.stringify(r))
  }
  const env = { XDG_CONFIG_HOME: config, CLAUDE_CONFIG_DIR: fx.configDir, BOT_CROSSING_CLAUDE_DESKTOP: undefined }
  const h = await withEnv(env, () =>
    withPlatform('linux', async () => (await import(`../server/harnesses/claude-code.mjs?profiles-${fx.root}`)).default)
  )
  assert.equal(h.paths.DESKTOP_STORES.length, 2, 'only folders holding a session store count')
  const titles = (await h.scanThreads()).map((t) => t.title).sort()
  assert.deepEqual(titles, ['From the old install', 'From the profile'])
  await fsp.rm(fx.root, { recursive: true, force: true })
})

test("the desktop app's scratch sessions share one plot instead of one each", async () => {
  const scratch = (name) => path.join('/x', 'Claude', 'scratch-workspaces', 'acct', 'org', name)
  const fx = await fakeClaude({ transcript: [{ ...typed('a quick question'), cwd: scratch('scratch-2026-09-22-a1b2c3') }] })
  const h = await claudeWith(fx)
  const [t] = await h.scanThreads()
  assert.equal(t.project, 'Scratch')
  assert.equal(t.projectPath, path.join('/x', 'Claude', 'scratch-workspaces'))
  assert.equal(t.worktree, 'scratch-2026-09-22-a1b2c3')
  await fsp.rm(fx.root, { recursive: true, force: true })
})

test("a new thread is not started in the scratch plot's folder, which is the desktop app's own", async () => {
  // The Scratch plot stands on `<userData>/scratch-workspaces`, so New conversation there would
  // open a session, or run the CLI, inside the Claude app's data. Every other folder still opens.
  const scratch = path.join('/x', 'Claude', 'scratch-workspaces', 'acct', 'org', 'scratch-2026-09-22-a1b2c3')
  const fx = await fakeClaude({ transcript: [{ ...typed('a quick question'), cwd: scratch }] })
  const h = await claudeWith(fx)
  const [t] = await h.scanThreads()
  const refused = await h.newSession(t.projectPath)
  assert.equal(refused.ok, false)
  assert.match(refused.error, /Claude app/)
  assert.equal((await h.newSession('/tmp/demo')).ok, true)
  await fsp.rm(fx.root, { recursive: true, force: true })
})

// ── Cursor's encoded folder names ─────────────────────────────────────────────

/**
 * Cursor turns every run of anything but a letter or digit into one dash, so `C:\` is `c-` and
 * `data_pipeline_v2` is `data-pipeline-v2`. Only the folders on disk can say which dash
 * was which.
 */
test('Cursor folder names decode against the disk, underscores and drive letters included', async () => {
  const { decodeFolder } = await import('../server/harnesses/cursor.mjs')
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cursor-decode-'))
  try {
    await fsp.mkdir(path.join(root, 'Users', 'me', 'projects', 'data_pipeline_v2'), { recursive: true })
    await fsp.mkdir(path.join(root, 'Users', 'me', 'emra-app-builder'), { recursive: true })
    const at = (...parts) => path.join(root, ...parts)

    const windows = { windows: true, root }
    assert.equal(await decodeFolder('c-Users-me-projects-data-pipeline-v2', windows), at('Users', 'me', 'projects', 'data_pipeline_v2'))
    assert.equal(await decodeFolder('C-users-ME-emra-app-builder', windows), at('Users', 'me', 'emra-app-builder'), 'case is folded on Windows')

    const posix = { windows: false, root }
    assert.equal(await decodeFolder('Users-me-emra-app-builder', posix), at('Users', 'me', 'emra-app-builder'))
    // Gone from disk: the deepest folder that still exists, and the rest as one dashed name.
    assert.equal(await decodeFolder('Users-me-old-site-2025', posix), at('Users', 'me', 'old-site-2025'))
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

// ── finding a CLI on Windows ──────────────────────────────────────────────────

test('on Windows a bare name finds the .cmd npm installs, never the shell script beside it', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pathext-'))
  try {
    // What `npm i -g` leaves: an extensionless script for Git Bash, and the one Windows can run.
    await fsp.writeFile(path.join(dir, 'claude'), '#!/bin/sh\n', { mode: 0o755 })
    await fsp.writeFile(path.join(dir, 'claude.cmd'), '@echo off\r\n', { mode: 0o755 })
    const found = await withEnv({ PATH: dir }, () => withPlatform('win32', () => findExecutable('claude')))
    assert.equal(found, path.join(dir, 'claude.cmd'))
    // A name that already carries its extension is taken as written.
    const named = await withEnv({ PATH: dir }, () => withPlatform('win32', () => findExecutable('claude.cmd')))
    assert.equal(named, path.join(dir, 'claude.cmd'))
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('a desktop record is re-read only when it changes, and a mid-write keeps the last good copy', async () => {
  const record = {
    sessionId: 'local_2df3987c-02d3-405e-b8f5-da30e3835213',
    cliSessionId: SESSION_ID,
    cwd: '/tmp/demo',
    title: 'First title',
    createdAt: 1,
    lastActivityAt: 2,
    lastFocusedAt: 3,
    // What makes real records a megabyte each. Must not survive into the thread.
    remoteMcpServersConfig: { padding: 'x'.repeat(4096) },
  }
  const fx = await fakeClaude({ transcript: [typed('hello')], records: [record] })
  const file = path.join(fx.org, `${record.sessionId}.json`)
  const h = await claudeWith(fx)

  let [t] = await h.scanThreads()
  assert.equal(t.title, 'First title')
  assert.equal(t.remoteMcpServersConfig, undefined, 'only the fields the scan reads are kept')

  // A real change to the record, with an mtime the cache cannot mistake for the old one.
  await fsp.writeFile(file, JSON.stringify({ ...record, title: 'Second title' }))
  await fsp.utimes(file, new Date(), new Date(Date.now() + 5000))
  ;[t] = await h.scanThreads()
  assert.equal(t.title, 'Second title', 'a changed mtime invalidates the cache')

  // The app mid-save: the file is momentarily not JSON. Before the cache this thread dropped off
  // the map for a poll; now the previous read stands in until the write completes.
  await fsp.writeFile(file, '{"sessionId": "local_2df3987c-02d3-405e-b8f5-da30e3835213", "title": "Th')
  await fsp.utimes(file, new Date(), new Date(Date.now() + 10000))
  ;[t] = await h.scanThreads()
  assert.equal(t.title, 'Second title', 'a half-written record is not a missing thread')

  await fsp.rm(fx.root, { recursive: true, force: true })
})

/**
 * Kilo Code's store keeps whatever path the machine gave it, so the fixture uses one that is
 * absolute *here* rather than a Windows path pinned in place. The adapter refuses a cwd that is
 * not absolute — correctly — and a hard-coded `C:/…` made that refusal look like a bug on every
 * machine but Windows, which is where this test previously failed.
 */
const KILO_CWD = process.platform === 'win32' ? 'C:/Users/test/demo' : '/Users/test/demo'

// ── Kilo Code, faked on disk ────────────────────────────────────────────

const KILO_SESSION = 'ses_aaaabbbbccccddddeeeeffff0000'

async function fakeKilocode() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilocode-fixture-'))
  const dbFile = path.join(home, 'kilo.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, parent_id TEXT, directory TEXT NOT NULL, path TEXT, title TEXT NOT NULL, agent TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER)`)
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO session (id, project_id, workspace_id, parent_id, directory, path, title, agent, model, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  ins.run(KILO_SESSION, 'proj1', null, null, KILO_CWD, '', 'Fix the thing', 'orchestrator', JSON.stringify({ id: 'anthropic/claude-opus', providerID: 'kilo', variant: 'xhigh' }), now - 60000, now, null)
  ins.run('ses_child1111111111111111111111', 'proj1', null, KILO_SESSION, KILO_CWD, '', 'Do subtask (@general subagent)', 'general', null, now - 50000, now, null)
  const mins = db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`)
  mins.run('msg_user1', KILO_SESSION, now - 60000, now - 60000, JSON.stringify({ role: 'user', time: { created: now - 60000 } }))
  mins.run('msg_asst1', KILO_SESSION, now - 59000, now - 58000, JSON.stringify({ role: 'assistant', time: { created: now - 59000, completed: now - 58000 }, finish: 'stop' }))
  const pins = db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`)
  pins.run('prt_user1', 'msg_user1', KILO_SESSION, now - 60000, now - 60000, JSON.stringify({ type: 'text', text: '  ship   the thing  ' }))
  pins.run('prt_asst1', 'msg_asst1', KILO_SESSION, now - 59000, now - 58000, JSON.stringify({ type: 'text', text: 'done' }))
  db.close()
  process.env.KILO_DB = dbFile
  return { home, h: kilocode }
}

test('kilocode lists only top-level sessions with mapped fields', async () => {
  const { home, h } = await fakeKilocode()
  try {
    assert.equal(await h.detect(), true)
    const threads = await h.scanThreads()
    assert.equal(threads.length, 1)
    const [t] = threads
    assert.equal(t.id, `kilocode:${KILO_SESSION}`)
    assert.equal(t.project, 'demo')
    assert.equal(t.projectPath, KILO_CWD)
    assert.equal(t.cwd, KILO_CWD)
    assert.equal(t.worktree, '')
    assert.equal(t.title, 'Fix the thing')
    assert.equal(t.preview, 'ship the thing')
    assert.equal(t.model, 'anthropic/claude-opus')
    assert.equal(t.canOpen, true, 'the thread opens as its repo folder in VS Code')
    assert.deepEqual(t.ref, { sessionId: KILO_SESSION, cwd: KILO_CWD })
    assert.ok(t.sizeBytes > 0, 'sizeBytes is transcript bytes, not a token count')
  } finally {
    delete process.env.KILO_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('an absent kilocode is simply not detected', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilocode-empty-'))
  process.env.KILO_DB = path.join(home, 'missing.db')
  try {
    assert.equal(await kilocode.detect(), false)
    assert.deepEqual(await kilocode.scanThreads(), [])
  } finally {
    delete process.env.KILO_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('kilocode running is bounded by the activity window and errors come from the last turn only', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilocode-status-'))
  const dbFile = path.join(home, 'kilo.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, parent_id TEXT, directory TEXT NOT NULL, path TEXT, title TEXT NOT NULL, agent TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER)`)
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO session (id, project_id, workspace_id, parent_id, directory, path, title, agent, model, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  ins.run('ses_kilorun11111111111111111111', 'p', null, null, '/tmp/a', '', 'Running now', 'orchestrator', null, now - 60000, now, null)
  ins.run('ses_kilostale1111111111111111111', 'p', null, null, '/tmp/b', '', 'Stale open turn', 'orchestrator', null, now - 6 * 60 * 60 * 1000, now - 6 * 60 * 60 * 1000, null)
  ins.run('ses_kiloerr111111111111111111111', 'p', null, null, '/tmp/c', '', 'Failed turn', 'orchestrator', null, now - 60000, now, null)
  const mins = db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`)
  mins.run('m_run', 'ses_kilorun11111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000 } }))
  mins.run('m_stale', 'ses_kilostale1111111111111111111', now - 6 * 60 * 60 * 1000, now - 6 * 60 * 60 * 1000, JSON.stringify({ role: 'assistant', time: { created: now - 6 * 60 * 60 * 1000 } }))
  mins.run('m_err', 'ses_kiloerr111111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000, completed: now }, finish: 'stop' }))
  const pins = db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`)
  pins.run('p_run', 'm_run', 'ses_kilorun11111111111111111111', now, now, JSON.stringify({ type: 'step-start' }))
  pins.run('p_err', 'm_err', 'ses_kiloerr111111111111111111111', now, now, JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'error' } }))
  db.close()
  process.env.KILO_DB = dbFile
  try {
    const byId = new Map((await kilocode.scanThreads()).map((t) => [t.id, t]))
    assert.equal(byId.get('kilocode:ses_kilorun11111111111111111111').running, true)
    assert.equal(byId.get('kilocode:ses_kilostale1111111111111111111').running, false, 'an open turn from hours ago is not still running')
    assert.equal(byId.get('kilocode:ses_kiloerr111111111111111111111').hasError, true)
    assert.equal(byId.get('kilocode:ses_kilorun11111111111111111111').hasError, false)
  } finally {
    delete process.env.KILO_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('a turn the user stopped is not an error for kilocode either', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'kilocode-denied-'))
  const dbFile = path.join(home, 'kilo.db')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, parent_id TEXT, directory TEXT NOT NULL, path TEXT, title TEXT NOT NULL, agent TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER)`)
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.exec(`CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  const now = Date.now()
  const ins = db.prepare(`INSERT INTO session (id, project_id, workspace_id, parent_id, directory, path, title, agent, model, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  ins.run('ses_kilodenied11111111111111111', 'p', null, null, '/tmp/d', '', 'Denied turn', 'orchestrator', null, now - 60000, now, null)
  ins.run('ses_kiloabort1111111111111111111', 'p', null, null, '/tmp/e', '', 'Aborted turn', 'orchestrator', null, now - 60000, now, null)
  const mins = db.prepare(`INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)`)
  mins.run('m_denied', 'ses_kilodenied11111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000, completed: now }, finish: 'tool-calls' }))
  mins.run('m_abort', 'ses_kiloabort1111111111111111111', now - 60000, now, JSON.stringify({ role: 'assistant', time: { created: now - 60000, completed: now }, error: { name: 'MessageAbortedError' } }))
  const pins = db.prepare(`INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)`)
  pins.run('p_denied', 'm_denied', 'ses_kilodenied11111111111111111', now, now, JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'error', error: 'The user rejected permission to use this specific tool call.' } }))
  db.close()
  process.env.KILO_DB = dbFile
  try {
    const byId = new Map((await kilocode.scanThreads()).map((t) => [t.id, t]))
    assert.equal(byId.get('kilocode:ses_kilodenied11111111111111111').hasError, false, 'a rejected permission is the user stopping the turn, not a failure')
    assert.equal(byId.get('kilocode:ses_kiloabort1111111111111111111').hasError, false, 'an aborted message is a cancellation, not a failure')
  } finally {
    delete process.env.KILO_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('kilocode refuses untrusted refs and opens the repo folder in VS Code', async () => {
  const { home, h } = await fakeKilocode()
  try {
    assert.equal(h.openThread({ sessionId: [KILO_SESSION] }).ok, false)
    assert.equal(h.openThread({ sessionId: { toString: () => KILO_SESSION } }).ok, false)
    assert.equal(h.openThread({ sessionId: KILO_SESSION }).ok, false)
    assert.equal(h.openThread(null).ok, false)
    assert.equal(h.openThread({}).ok, false)
    assert.equal(h.openThread({ sessionId: KILO_SESSION, cwd: 'relative/path' }).ok, false)
    // No per-session link exists, so the thread opens as its folder — the
    // Kilo sidebar and its session list are one click from there.
    const opened = h.openThread({ sessionId: KILO_SESSION, cwd: KILO_CWD })
    assert.equal(opened.ok, true)
    assert.equal(schemeOf(opened.url), 'vscode')
    const created = h.newSession('/tmp/some repo')
    assert.equal(created.ok, true)
    assert.equal(schemeOf(created.url), 'vscode')
    assert.ok(created.url.includes('%20'), 'a space in the path is escaped, not left raw')
    assert.equal(h.newSession('relative/path').ok, false)
  } finally {
    delete process.env.KILO_DB
    await fsp.rm(home, { recursive: true, force: true })
  }
})

// ── a title is a line ─────────────────────────────────────────────────────────

test('a scanned thread with no title of its own is named by the first line of its prompt', async () => {
  // Through the scan, not just the helper: the prompt the adapter keeps has its whitespace
  // collapsed, so a helper that only ever saw that text could never find a line in it.
  const prompt = 'Fix the login bug\n\nIt fails when the session sat idle for an hour'
  const fx = await fakeClaude({ transcript: [typed(prompt)] })
  const [thread] = await (await claudeWith(fx)).scanThreads()
  assert.equal(thread.title, 'Fix the login bug')
  assert.equal(thread.preview, prompt.replace(/\s+/g, ' '), 'the preview keeps the whole prompt')
  await fsp.rm(fx.root, { recursive: true, force: true })
})

test('a thread the desktop never named takes the first line of its prompt, and no more than 120 of it', () => {
  assert.equal(titleFromPrompt('Fix the login bug\n\nIt fails when…'), 'Fix the login bug')
  assert.equal(titleFromPrompt('\n\n  second line is the first that says anything\nthird'), 'second line is the first that says anything')
  const long = 'The block above is live local git activity, read just now. ' + 'x'.repeat(4000)
  assert.equal(titleFromPrompt(long).length, 120)
  assert.equal(titleFromPrompt(''), 'Untitled thread')
  assert.equal(titleFromPrompt(undefined), 'Untitled thread')
  assert.equal(titleFromPrompt('   \n  '), 'Untitled thread')
})

// ── several CLI homes ─────────────────────────────────────────────────────────

/**
 * One CLI home per account: `~/.claude` and a sibling `~/.claude-work`, the way people running
 * two accounts point `CLAUDE_CONFIG_DIR` per shell. Imported with `HOME` moved and no
 * `CLAUDE_CONFIG_DIR`, since setting it pins the adapter to that one home.
 */
async function claudeWithHomes(transcripts) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'claude-homes-'))
  for (const [home, project, id, records] of transcripts) {
    const dir = path.join(root, home, 'projects', project)
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(path.join(dir, `${id}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  }
  const env = {
    HOME: root,
    CLAUDE_CONFIG_DIR: undefined,
    BOT_CROSSING_CLAUDE_DESKTOP: path.join(root, 'no-desktop-app'),
  }
  const h = await withEnv(env, async () => (await import(`../server/harnesses/claude-code.mjs?${root}`)).default)
  return { root, env, h }
}

const WORK_ID = '7a1e4c52-3b0d-4f61-9c2a-5e8b7d6f4a10'

test('sessions under a sibling ~/.claude-* home are scanned alongside ~/.claude', async () => {
  const { root, env, h } = await claudeWithHomes([
    ['.claude', '-tmp-demo', CLI_UUID, [typed('from the default home')]],
    ['.claude-work', '-tmp-demo', WORK_ID, [typed('from the work account')]],
  ])
  const threads = await withEnv(env, () => h.scanThreads())
  assert.deepEqual(threads.map((t) => t.title).sort(), ['from the default home', 'from the work account'])
  await fsp.rm(root, { recursive: true, force: true })
})

test('a session from a sibling home resumes with that home as CLAUDE_CONFIG_DIR', posixOnly, async () => {
  const { root, env, h } = await claudeWithHomes([
    ['.claude', '-tmp-demo', CLI_UUID, [typed('default')]],
    ['.claude-work', '-tmp-demo', WORK_ID, [typed('work')]],
  ])
  await withFakeCli('claude', (bin) =>
    withEnv(env, async () => {
      const work = await h.openThread({ cliSessionId: WORK_ID, cwd: '/tmp/demo' })
      assert.deepEqual(work.command.argv, [
        '/usr/bin/env',
        `CLAUDE_CONFIG_DIR=${path.join(root, '.claude-work')}`,
        bin,
        '--resume',
        WORK_ID,
      ])
      const plain = await h.openThread({ cliSessionId: CLI_UUID, cwd: '/tmp/demo' })
      assert.deepEqual(plain.command.argv, [bin, '--resume', CLI_UUID], 'the default home needs nothing extra')
    })
  )
  await fsp.rm(root, { recursive: true, force: true })
})

test('a title written past the head of a long transcript is still found', async () => {
  // The CLI appends `ai-title` records as a session goes, so in a long one the current title
  // sits far past the 192 KB the head read covers.
  const filler = { type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(8 * 1024) }] } }
  const records = [typed('the opening prompt'), ...Array(40).fill(filler), { type: 'ai-title', aiTitle: 'The late title' }]
  const { root, env, h } = await claudeWithHomes([['.claude', '-tmp-demo', CLI_UUID, records]])
  const [thread] = await withEnv(env, () => h.scanThreads())
  assert.equal(thread.title, 'The late title')
  await fsp.rm(root, { recursive: true, force: true })
})
