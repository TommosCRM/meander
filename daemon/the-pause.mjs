// What the CPU guard pauses, and whose a process is: pure, so tests give the processes and the plan (Yura, 16 Dec 13:25:
// «все свободные ядра — задаче номер один»; the lowest task stands first; never 100%). Imported by the-cores.mjs (copy it beside).
//
// 17 Dec 13:45 the guard paused «settings-one-home» (third in the order) while a builder of a lower task and six processes of no
// task went on: it never paused «the first task of the turn», which was the lower one, and it could not tell whose a process was
// (its own GraphQL read of the PRs broke on «tommos-site#389» and on the rate limit), so a builder's tests stood as «no task».

/** Every folder a path lies in or is. */
const under = (cwd, d) => !!d && (cwd === d || cwd.startsWith(d.replace(/\/$/, '') + '/'))
// A script of the lead that names a PR: «merge-with-the-lock.sh 3750», «scripts/merge 3750», «arm-3701.sh», «gh pr merge 3750».
const PR_IN = /(?:merge[\w.-]*|arm[\w.-]*|review[\w.-]*|deploy[\w.-]*|gate[\w.-]*|\bpr\s+\w+)\s+#?([1-9][0-9]{1,5})\b|\barm-([1-9][0-9]{1,5})\b/gi

/**
 * The task a heavy process works for, or null (no task). p: {cwd, chain: the command lines of it and its parents}.
 * where: {tasks: [{id, dirs}] (trees and dirs of tasks.json), dirs: {path: id} (the worktrees the live builders' briefs name),
 *         prs: {n: id} (every PR the record joined to a task), branches: {branch: id} (the open PRs' heads), worktrees: Map branch to path}.
 * p.cwds: the folders of its parents. In order, for its folder and then its parents': a folder of the task; a worktree a builder's
 * brief names; the worktree of an open PR's branch; a worktree «wt-<id>». Then a worktree or a PR a command of its chain names.
 */
export function ownerOf(p, where) {
  // Its own folder first, then its parents' (a review's sandbox runs under the worktree's review-before-push).
  for (const cwd of [p.cwd ?? '', ...(p.cwds ?? [])]) {
    for (const t of where.tasks ?? []) if ((t.dirs ?? []).some(d => under(cwd, d))) return t.id
    for (const [d, id] of Object.entries(where.dirs ?? {})) if (under(cwd, d)) return id
    for (const [b, id] of Object.entries(where.branches ?? {})) { const d = where.worktrees?.get?.(b); if (d && under(cwd, d)) return id }
    // A worktree named for its task: «wt-<id>» (the lead's way of naming them).
    for (const t of where.tasks ?? []) if (cwd.split('/').some(s => s === 'wt-' + t.id)) return t.id
  }
  for (const c of p.chain ?? []) {
    for (const d of Object.keys(where.dirs ?? {})) if (c.includes(d + '/') || c.endsWith(d) || c.includes(d + ' ')) return where.dirs[d]
    for (const m of String(c).matchAll(PR_IN)) { const n = m[1] ?? m[2]; if (where.prs?.[n]) return where.prs[n] }
  }
  return null
}

/**
 * The one to pause when the cores are too busy, or null. running: [{t: {id}, i, ps}] with i the place in the order (0: task one,
 * 999: the processes of no task). The lowest goes first: the processes of no task, then the lowest task up; task one never.
 * stopped: [{task}] already paused. cpuOf(x): its processes' share of a core in %; one under half a core frees nothing and is passed.
 */
export function pickToPause({ running, stopped = [], cpuOf, lockedOf = () => false }) {
  const c = [...running].filter(x => x.i > 0 && x.ps?.length && !stopped.some(s => s.task === x.t.id)).sort((a, b) => b.i - a.i)
  return c.find(x => cpuOf(x) >= 50 && !lockedOf(x)) ?? null
}

// The locks the whole box waits on: the full gate's (scripts/gate) and the review's mirror (review-before-push). A frozen holder
// would stall every session, task one first: a group that holds one is never frozen.
export const BOX_LOCK = /\/the-full-gate\.lock$|\/mirror\.lock$/
/** fds: the targets of the open files of a process group (readlink of /proc/<pid>/fd/*). */
export const holdsABoxLock = fds => fds.some(f => BOX_LOCK.test(String(f)))

/** The worktrees a builder's brief names (its first line): the folders right beside the repository, not the repository itself. */
export function briefPathsOf(first, repoDir) {
  let text = ''
  try { const m = JSON.parse(first)?.message?.content; text = typeof m === 'string' ? m : Array.isArray(m) ? m.map(x => x?.text ?? '').join('\n') : '' } catch { text = String(first) }
  const parent = String(repoDir).replace(/\/[^/]+\/?$/, '')
  const re = new RegExp(parent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/[\\w.-]+', 'g')
  return [...new Set((text.slice(0, 16000).match(re) ?? []).map(s => s.replace(/[.]+$/, '')))].filter(d => d !== repoDir)
}

/** What cores.json says of the processes of no task: each one's command and folder. */
export const looseProcs = ps => ps.map(p => ({ pid: p.pid, cwd: p.cwd, cmd: String(p.cmd ?? '').slice(0, 100), ...(p.task ? { task: p.task } : {}) }))
