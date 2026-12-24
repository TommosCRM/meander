// What the CPU guard pauses, and whose a process is: pure, so tests give the processes and the plan (Yura, 16 Dec 13:25:
// «все свободные ядра — задаче номер один»; the lowest task stands first; never 100%). Imported by the-cores.mjs (copy it beside).
//
// 17 Dec 13:45 the guard paused «settings-one-home» (third in the order) while a builder of a lower task and six processes of no
// task went on: it never paused «the first task of the turn», which was the lower one, and it could not tell whose a process was
// (its own GraphQL read of the PRs broke on «tommos-site#389» and on the rate limit), so a builder's tests stood as «no task».

/** The folder a task's «trees» or «dirs» names: a whole path as it is; a bare name («wt-invoice-no-pdf») is that folder beside the repository. */
const folderOf = (d, repoDir) => !d || d.startsWith('/') || !repoDir ? d : repoDir.replace(/\/+$/, '').replace(/\/[^/]+$/, '') + '/' + d
/** The tasks with each folder of their «trees» and «dirs» as a whole path. */
export const withFolders = (tasks, repoDir) => tasks.map(t => ({ ...t, ...(t.trees ? { trees: t.trees.map(d => folderOf(d, repoDir)) } : {}), ...(t.dirs ? { dirs: t.dirs.map(d => folderOf(d, repoDir)) } : {}) }))

/** «git worktree list --porcelain»: branches: branch to folder; heads: commit to folder (a commit two worktrees stand on names neither). */
export function worktreesOf(text) {
  const branches = new Map(), heads = new Map(), twice = new Set()
  for (const b of String(text).split('\n\n')) {
    const path = b.match(/^worktree (.+)$/m)?.[1], head = b.match(/^HEAD ([0-9a-f]{40})$/m)?.[1], branch = b.match(/^branch refs\/heads\/(.+)$/m)?.[1]
    if (!path) continue
    if (branch) branches.set(branch, path)
    if (head) { if (heads.has(head)) twice.add(head); heads.set(head, path) }
  }
  for (const h of twice) heads.delete(h)
  return { branches, heads }
}

/** What ownerOf reads. tasks: tasks.json; record: where.json of plan-live; worktrees: worktreesOf's answer; repoDir: the repository. */
export const whereOf = ({ tasks = [], record = {}, worktrees, repoDir }) => ({
  tasks: withFolders(tasks, repoDir).map(t => ({ id: t.id, dirs: [...(t.trees ?? []), ...(t.dirs ?? [])] })),
  dirs: record.dirs ?? {}, prs: record.prs ?? {}, branches: record.branches ?? {}, worktrees: worktrees?.branches, heads: worktrees?.heads,
})

/**
 * The place of each task in the order: [{t, i}]. The order is the one of the turn (the-turn.mjs): approved, minus Hold, minus done,
 * whatever the status word is: on 22 Dec 22:29 the chat, worked at place 4, was still «new», and its review stood frozen as «no task».
 * Place 0 is never frozen: the first task in work (status «running»), and each task above it.
 */
export function placesOf({ tasks = [], approved = [], paused = [] }) {
  const by = new Map(tasks.map(t => [t.id, t]))
  const order = approved.filter(id => by.has(id) && by.get(id).status !== 'done' && !paused.includes(id)).map(id => by.get(id))
  const one = Math.max(0, order.findIndex(t => t.status === 'running'))
  return order.map((t, n) => ({ t, i: Math.max(0, n - one) }))
}

/**
 * The frozen processes that stand under another name than their task's (frozen as «no-task» before their task was known): each goes
 * to its task, and stays frozen only when that task stands frozen itself. members: {frozen task: [{pid, task}]}, all that its cgroup
 * holds; order: the ids of the order. A process of no task, or of a task out of the order, stays where it is.
 */
export const movesOf = ({ stopped, members, order }) => stopped.flatMap(s => (members[s.task] ?? [])
  .filter(m => m.task && m.task !== s.task && order.includes(m.task))
  .map(m => ({ pid: m.pid, from: s.task, to: m.task, frozen: stopped.some(x => x.task === m.task) })))

/** Every folder a path lies in or is. */
const under = (cwd, d) => !!d && (cwd === d || cwd.startsWith(d.replace(/\/$/, '') + '/'))
// A script that is run for a PR: «bash merge-with-the-lock.sh 3750», «scripts/merge 3750», «arm-3701.sh», «gh pr merge 3750». The command
// must BE that script: a program whose text only names a PR (a peer-ask, a prompt) is not it.
const PR_IN = /^(?:(?:\S*\/)?(?:sh|bash|dash|zsh|node|bun|python[\d.]*|env|nice|timeout\s+\S+)\s+(?:--import\s+\S+\s+|-(?!\w*c\s)[\w-]+\s+)*)*(?:(?:\S*\/)?(?:[\w.-]*(?:merge|arm|review|deploy|gate)[\w.-]*|gh\s+pr\s+\w+)\s+#?([1-9][0-9]{1,5})\b|(?:\S*\/)?arm-([1-9][0-9]{1,5})\b)/i

/**
 * The task a heavy process works for, or null (no task). p: {cwd, chain: the command lines of it and its parents}.
 * where: {tasks: [{id, dirs}] (trees and dirs of tasks.json), dirs: {path: id} (the worktrees the live builders' briefs name),
 *         prs: {n: id} (every PR the record joined to a task), branches: {branch: id} (the open PRs' heads), worktrees: Map branch to path,
 *         heads: Map commit to path} (whereOf makes it).
 * p.cwds: the folders of its parents. In order, for its folder and then its parents': a folder of the task; a worktree a builder's
 * brief names; the worktree of an open PR's branch; a worktree «wt-<id>». Then the worktree that stands on a commit its folders
 * name; then the PR a script of its chain is run for.
 */
export function ownerOf(p, where) {
  // Its own folder first, then its parents' (a review's sandbox runs under the worktree's review-before-push).
  const byFolders = (cwds) => { for (const cwd of cwds) {
    for (const t of where.tasks ?? []) if ((t.dirs ?? []).some(d => under(cwd, d))) return t.id
    for (const [d, id] of Object.entries(where.dirs ?? {})) if (under(cwd, d)) return id
    for (const [b, id] of Object.entries(where.branches ?? {})) { const d = where.worktrees?.get?.(b); if (d && under(cwd, d)) return id }
    // A worktree named for its task: «wt-<id>» (the lead's way of naming them).
    for (const t of where.tasks ?? []) if (cwd.split('/').some(s => s === 'wt-' + t.id)) return t.id
  } return null }
  const own = byFolders([p.cwd ?? '', ...(p.cwds ?? [])])
  if (own) return own
  // A review's reader runs in «…/sandbox/review-<commit>/review». Its parents name the worktree; when they are gone, the commit still does.
  for (const s of [p.cwd ?? '', ...(p.cwds ?? [])]) for (const [sha] of String(s).matchAll(/\b[0-9a-f]{40}\b/g)) {
    const d = where.heads?.get?.(sha), id = d ? byFolders([d]) : null
    if (id) return id
  }
  // The text of a command names no owner: on 23 Dec 2026 the reviewer's peer-ask that named a builder's worktree stood frozen for two hours.
  for (const c of p.chain ?? []) { const m = PR_IN.exec(String(c)), n = m?.[1] ?? m?.[2]; if (n && where.prs?.[n]) return where.prs[n] }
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

// The turn of the walks of the screens (the-crm, scripts/lib/one-walk-at-a-time.mjs). A child «flock» of the walk holds it, not
// the walk: a walk that stands frozen keeps the turn, and on 23 Dec 2026 every other walk waited 20 minutes and failed.
export const WALK_LOCK = /\/the-walk-of-the-screens\.lock$/
/**
 * True when the process belongs to a walk with the turn: it is the walk, one that the walk started (its browser), or one the walk
 * runs under (the vitest that started it). p.pids: it and its parents; walks: [[the walk, its parents]]. Only the walk itself
 * counts among p's parents: every builder of the box runs under one «claude», and that shared parent must shield nobody.
 */
export const keepsAWalkRunning = (p, walks) => walks.some(w => p.pids.includes(w[0]) || w.includes(p.pid))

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
