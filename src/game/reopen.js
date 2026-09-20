/**
 * The "reopen a colony" catalogue: every repo you have a thread in, whether or not it is
 * still on the map, grouped so the sidebar can offer it back.
 *
 * The map only draws repos with a live session (see `liveThreadsForColony`); this is the
 * opposite view — all of them, dormant included — so you can wake one up again. Pure and
 * browser-free so the grouping and the search can be tested without a DOM: the panel layer
 * only ever renders what these functions return.
 */
import { isActiveToday } from './hidden-projects.js'

/** The value that appears most often in a list, ignoring empties. '' when there is none. */
function mostCommon(values) {
  const counts = new Map()
  let best = ''
  let bestN = 0
  for (const v of values) {
    if (!v) continue
    const n = (counts.get(v) ?? 0) + 1
    counts.set(v, n)
    if (n > bestN) {
      bestN = n
      best = v
    }
  }
  return best
}

/**
 * Group every scanned thread into the repos you could reopen, most recently active first.
 *
 * A repo's `path` and `harness` are the most common answer among its threads, the same way
 * the colony picks them for a zone — a checkout worked on from two harnesses gets a new
 * session in whichever it is mostly used from. `live` is true when any of its threads still
 * holds ground on the map, so the panel can mark the ones already out there.
 *
 * Errands (a thread's subagents, carrying `parentId`) are left out: they have no session of
 * their own to resume, so they are not something you reopen.
 */
export function buildReopenCatalog(threads, now = Date.now()) {
  const byRepo = new Map()
  for (const t of threads || []) {
    if (t.archived || t.parentId) continue
    const name = t.project || 'unknown'
    let repo = byRepo.get(name)
    if (!repo) {
      repo = { name, path: '', harness: '', live: false, lastActivityAt: 0, conversations: [], _paths: [], _harnesses: [] }
      byRepo.set(name, repo)
    }
    if (isActiveToday(t, now)) repo.live = true
    repo._paths.push(t.projectPath || t.cwd || '')
    repo._harnesses.push(t.harness || '')
    const at = t.lastActivityAt || t.createdAt || 0
    if (at > repo.lastActivityAt) repo.lastActivityAt = at
    repo.conversations.push({
      id: t.id,
      title: t.title || 'Untitled thread',
      lastActivityAt: at,
      canOpen: t.canOpen !== false,
      ref: t.ref ?? null,
      harness: t.harness || '',
      harnessName: t.harnessName || '',
    })
  }

  const repos = [...byRepo.values()]
  for (const repo of repos) {
    repo.path = mostCommon(repo._paths)
    repo.harness = mostCommon(repo._harnesses)
    delete repo._paths
    delete repo._harnesses
    repo.conversations.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  }
  repos.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.name.localeCompare(b.name))
  return repos
}

/**
 * Filter a built catalogue by a repo-name query: a case-insensitive substring match. An empty
 * query returns the catalogue untouched, so the panel shows everything before you type.
 */
export function filterReopenCatalog(catalog, query = '') {
  const q = String(query).trim().toLowerCase()
  if (!q) return catalog
  return catalog.filter((repo) => repo.name.toLowerCase().includes(q))
}
