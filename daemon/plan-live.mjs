// What really runs now, for the pane «План Tommos». Read only: GitHub (GraphQL, the deploys), the builders' transcripts' age, the worktrees' newest file.
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync, readdirSync, readlinkSync, realpathSync, openSync, readSync, closeSync, renameSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'
import { proveSteps, stepKey, readMail, prRef, readPrsKept, isWorker } from './steps.mjs'
import { projectDirsOf, movingOf, stillMarks, joinPrs, ownSteps, scanWorkers, briefLineOf, waitLine, shardsSaid, holdsNag, mayClose, markDone, agentTasksOf, saidSince, agentsSince, reopenWhy, reopenLine, markReopened, handFresh, runSince, currentJoined } from './record.mjs'
import { briefPathsOf, withFolders } from './the-pause.mjs'
import { busyReasons, gatesOf, stoppedAtOf, subagentParentOf, peerWait, readPeerMail, WORK_PROC } from './busy.mjs'
import { holdMoves, waitOfTask, theApprovalsAfter, markHold } from './hold.mjs'
// The settings of this box: ~/.config/meander/config.json (or MEANDER_CONFIG), as meander.config.example.json shows.
const C = JSON.parse(readFileSync(process.env.MEANDER_CONFIG ?? joinPath(homedir(), '.config/meander/config.json'), 'utf8'))
const DIR = C.planDir, T = C.taskOutputs
// Config keys for the proof of steps (all optional): sqlRead (a command that takes SQL as its last argument), mailDir, versionUrl, stateDir.
const STATE = C.stateDir ?? joinPath(homedir(), '.local/state/meander')
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
const run = (cmd, args) => new Promise(ok => execFile(cmd, args, { timeout: 20000, maxBuffer: 4e6 }, (e, out) => ok(e && !out ? null : out)))
// A folder of «trees» or «dirs» may be a bare name: read as that folder beside the repository. Never written back: each write below edits the file's own text.
let tasks = withFolders(JSON.parse(readFileSync(DIR + '/tasks.json', 'utf8')), C.repoDir)
let approved = [], paused = []
try { const y = JSON.parse(readFileSync(DIR + '/' + C.approvalsFile, 'utf8')); approved = y.approved ?? []; paused = y.paused ?? [] } catch {}
// A builder is a Claude Code Agent run whose brief, or the last message of its session, says «task: <id>» (record.mjs worksNow): a transcript (or a task output) written in the last 3 minutes. Its first line, its last bytes and what is new since the last look are read.
const headsFile = joinPath(STATE, 'heads2.json')
const listDir = d => { try { return readdirSync(d) } catch { return [] } }
// The lead's, the front's (front/) and the worktrees' sessions each have their own folder of transcripts.
const projectsRoot = joinPath(homedir(), '.claude/projects')
const projectDirs = C.agentsDir ? [C.agentsDir] : projectDirsOf(listDir(projectsRoot), (C.repoDir ?? '').replace(/\//g, '-')).map(d => joinPath(projectsRoot, d))
const transcripts = () => [...projectDirs.flatMap(d => listDir(d).map(s => joinPath(d, s, 'subagents')).flatMap(sd => listDir(sd).filter(f => f.endsWith('.jsonl')).map(f => joinPath(sd, f)))),
  ...listDir(T.replace(/[^/]+\/tasks\/$/, '')).map(s => joinPath(T.replace(/[^/]+\/tasks\/$/, ''), s, 'tasks')).flatMap(td => listDir(td).filter(f => f.endsWith('.output')).map(f => joinPath(td, f)))]
const headOf = p => { const fd = openSync(p, 'r'); try { const b = Buffer.alloc(65536); const n = readSync(fd, b, 0, b.length, 0); return briefLineOf(b.toString('utf8', 0, n)) } finally { closeSync(fd) } }
const tailOf = p => { const fd = openSync(p, 'r'); try { const n = Math.min(8192, statSync(p).size), b = Buffer.alloc(n); readSync(fd, b, 0, n, statSync(p).size - n); return b.toString('utf8') } finally { closeSync(fd) } }
// What its session told each builder, kept in said.json: a look reads only the bytes written since the last one. A transcript not read
// yet is read whole once; for the closed tasks at most 200 MB in one run, and until then its brief stands.
const saidFile = joinPath(STATE, 'said.json'), saidAll = readJson(saidFile, {}), saidDone = new Map(), reals = new Map()
let saidLeft = 200e6, saidChanged = false
const realOf = p => { if (!reals.has(p)) { let r = p; try { r = realpathSync(p) } catch {} reals.set(p, r) } return reals.get(p) }
const saidOf = (p, whole) => {
  const f = realOf(p)
  if (!/\/subagents\/[^/]+\.jsonl$/.test(f)) return []
  if (saidDone.has(f)) return saidDone.get(f)
  const was = saidAll[f] ?? null
  try {
    const size = statSync(f).size, news = size - (was && was.to <= size ? was.to : 0)
    if (!whole && news > saidLeft) return was?.said ?? []
    if (!whole) saidLeft -= news
    const fd = openSync(f, 'r')
    try { saidAll[f] = saidSince((from, n) => { const b = Buffer.alloc(n); return b.subarray(0, readSync(fd, b, 0, n, from)) }, size, was, l => briefPathsOf(l, C.repoDir ?? '')) } finally { closeSync(fd) }
    saidChanged ||= saidAll[f].to !== was?.to
    saidDone.set(f, saidAll[f].said)
    return saidAll[f].said
  } catch { return was?.said ?? [] }
}
// A task the plan closed (doneAt) is a candidate to be reopened by the record for 72 h; a closed task is not otherwise read.
const cand = tasks.filter(t => approved.includes(t.id) && t.status === 'done' && Date.now() - Date.parse(t.doneAt ?? '') < 72 * 3600e3)
const pre = tasks.filter(t => approved.includes(t.id) && (t.status !== 'done' || cand.includes(t))), preIds = pre.map(t => t.id)
// A PR joins its task by itself (a «Task: <id>» line, the id in the title or body, a branch in the task's trees); a join is kept in joined.json, so a merged PR stays with its task.
const joinedFile = joinPath(STATE, 'joined.json')
const joined = readJson(joinedFile, {})
const FIELDS = 'number state isDraft mergedAt baseRefName mergeQueueEntry{state position} mergeCommit{oid} commits(last:1){nodes{commit{committedDate messageHeadline checkSuites(first:30){nodes{status checkRuns(first:20){nodes{name status conclusion startedAt}}}}}}}'
// Every PR a task names (its prs, the PRs joined to it, the PR of each step) is checked at the edge: only a number of this repo reaches the query, so one wrong entry never breaks the read of the others.
const refsOf = t => [...(t.prs ?? []), ...(joined[t.id] ?? []), ...(t.steps ?? []).map(s => s.pr).filter(x => x != null)]
const numsOf = ts => [...new Set(ts.flatMap(refsOf).map(x => prRef(x, C.repo).n).filter(Boolean))]
// Only the PRs of tasks not done are read: a done task's PRs are read only when the record reopens it (fresh, below).
const known = numsOf(pre.filter(t => t.status !== 'done'))
// A merged PR's facts never change: read once, kept in merged-prs.json, never asked again; the rest is asked in reads of at most 20.
const keptFile = joinPath(STATE, 'merged-prs.json')
const kept = readJson(keptFile, {})
const [gq, dep, openJson, recentJson] = await Promise.all([
  readPrsKept(run, C.repo, known, FIELDS, kept),
  run('gh', ['run', 'list', '--repo', C.repo, '--workflow', 'deploy.yml', '--limit', '12', '--json', 'status,conclusion,createdAt']),
  run('gh', ['api', 'repos/' + C.repo + '/pulls?state=open&per_page=100']), // REST: its own rate bucket, apart from GraphQL's
  cand.length ? run('gh', ['api', 'repos/' + C.repo + '/pulls?state=all&sort=created&direction=desc&per_page=40']) : null,
])
let openPrs = []; try { openPrs = (openJson ? JSON.parse(openJson) : []).map(p => ({ number: p.number, title: p.title, body: p.body, headRefName: p.head?.ref })) } catch {}
// The record reopens a task whose work went on after its doneAt: a builder began (or kept writing), or a PR «Task: <id>» was opened. Done again only when that work's PRs are merged and no builder works it.
const reopened = []
if (cand.length) {
  let recent = []; try { recent = (recentJson ? JSON.parse(recentJson) : []).map(p => ({ number: p.number, body: p.body, created: Date.parse(p.created_at) })) } catch {}
  const since = Math.min(...cand.map(t => Date.parse(t.doneAt)))
  const heads = readJson(headsFile, {}); let headsChanged = false
  const cachedHead = p => { if (!(p in heads)) { let first = headOf(p), ids = agentTasksOf(first), ts = null; try { ts = JSON.parse(first).timestamp ?? null } catch {} heads[p] = { ids, ts }; headsChanged = true } const h = heads[p]; return JSON.stringify({ timestamp: h.ts, message: { content: h.ids.length ? 'task: ' + h.ids.join(', ') : '' } }) }
  const agents = agentsSince({ list: transcripts, mtime: p => statSync(p).mtimeMs, head: cachedHead, said: p => saidOf(p, false) }, since, cand.map(t => t.id), tasks.map(t => t.id))
  try { if (headsChanged) { mkdirSync(STATE, { recursive: true }); writeFileSync(headsFile, JSON.stringify(heads)) } } catch {}
  for (const t of cand) { const why = reopenWhy(t, { agents, prs: recent }); if (why) reopened.push({ id: t.id, line: reopenLine(why) }) }
}
try { if (reopened.length) { const f = DIR + '/tasks.json'; const out = markReopened(readFileSync(f, 'utf8'), reopened); writeFileSync(f + '.tmp', out); renameSync(f + '.tmp', f); tasks = withFolders(JSON.parse(out), C.repoDir) } } catch {}
const live = tasks.filter(t => approved.includes(t.id) && t.status !== 'done')
// A run of a task begins when the daemon first sees it running and ends when it is done: a PR merged before it is no proof of it.
const runsFile = joinPath(STATE, 'runs.json')
const runsNow = runSince(readJson(runsFile, {}), tasks.filter(t => approved.includes(t.id)), Date.now())
try { if (runsNow.changed) { mkdirSync(STATE, { recursive: true }); writeFileSync(runsFile, JSON.stringify(runsNow.runs)) } } catch {}
// A builder: a transcript whose turn has not ended, written in the last 3 minutes or silent up to 30 while a tool call of it runs.
// A transcript in the front's session folder (…-front) is the front's builder; any other is the lead's.
const kindOf = p => /-front\/[^/]+\/subagents\//.test(p) ? 'front' : 'builder'
// A builder its session recorded as stopped (a «completed», «killed» or «failed» notification of its task-id in the last 8 MB of
// the session's transcript, <session>.jsonl beside <session>/subagents/) is no builder from that moment (17 Dec: TaskStop).
const parentTails = new Map()
const stoppedAt = p => {
  const ref = subagentParentOf(p, realpathSync)
  if (!ref) return null
  const { parent, id } = ref
  if (!parentTails.has(parent)) {
    let s = null
    try { const size = statSync(parent).size, n = Math.min(8e6, size), b = Buffer.alloc(n), fd = openSync(parent, 'r'); try { readSync(fd, b, 0, n, size - n) } finally { closeSync(fd) } s = b.toString('utf8') } catch {}
    parentTails.set(parent, s)
  }
  const tail = parentTails.get(parent)
  return tail ? stoppedAtOf(tail, id) : null
}
const workersSeenNow = scanWorkers({ list: transcripts, mtime: p => statSync(p).mtimeMs, head: headOf, tail: tailOf, stoppedAt, said: p => saidOf(p, true) }, Date.now(), live.map(t => t.id), { kindOf, briefOf: f => briefPathsOf(f, C.repoDir ?? ''), known: tasks.map(t => t.id) })
// A transcript silent for 72 h is no candidate any more: its line goes.
try {
  for (const f of Object.keys(saidAll)) if (!saidDone.has(f)) { let m = 0; try { m = statSync(f).mtimeMs } catch {} if (Date.now() - m > 72 * 3600e3) { delete saidAll[f]; saidChanged = true } }
  if (saidChanged) { mkdirSync(STATE, { recursive: true }); writeFileSync(saidFile + '.tmp', JSON.stringify(saidAll)); renameSync(saidFile + '.tmp', saidFile) }
} catch {}
const builders = new Map([...workersSeenNow].map(([id, o]) => [id, o.from]))
const frontBuilders = new Map([...workersSeenNow].filter(([, o]) => o.kinds.has('front')).map(([id, o]) => [id, o.from]))
let joinedChanged = false
for (const [id, ns] of joinPrs(live, openPrs)) { const all = [...new Set([...(joined[id] ?? []), ...ns])]; if (all.length !== (joined[id] ?? []).length) { joined[id] = all; joinedChanged = true } }
const prs = numsOf(live)
const fresh = prs.filter(n => !known.includes(n))
if (fresh.length && gq.error) for (const n of fresh) gq.miss[n] = gq.error // GitHub refused already: not asked again in this read
else if (fresh.length) { const g2 = await readPrsKept(run, C.repo, fresh, FIELDS, kept); Object.assign(gq.got, g2.got); Object.assign(gq.miss, g2.miss); gq.changed ||= g2.changed; gq.error ||= g2.error }
try { if (gq.changed) { mkdirSync(STATE, { recursive: true }); writeFileSync(keptFile + '.tmp', JSON.stringify(kept)); renameSync(keptFile + '.tmp', keptFile) } } catch {}
const data = gq.got, miss = gq.miss
try { if (joinedChanged) { mkdirSync(STATE, { recursive: true }); writeFileSync(joinedFile, JSON.stringify(joined)) } } catch {}
const deploys = dep ? JSON.parse(dep) : []
const of = n => {
  const p = data[n]
  if (!p) return null
  const gates = gatesOf(p.commits?.nodes?.[0]?.commit?.checkSuites?.nodes)
  const isLive = !!p.mergedAt && deploys.some(d => d.conclusion === 'success' && Date.parse(d.createdAt) >= Date.parse(p.mergedAt) - 5000)
  // A merge of main into the branch (GitHub's «Update branch») is no work of a builder: it proves no delivery.
  const head = p.commits?.nodes?.[0]?.commit
  const lastAt = /^Merge (branch|remote-tracking branch|pull request)\b/.test(head?.messageHeadline ?? '') ? NaN : Date.parse(head?.committedDate ?? '')
  return { n, lastAt: Number.isFinite(lastAt) ? lastAt : null, mergeOid: p.mergeCommit?.oid ?? null, state: p.state, draft: p.isDraft, base: p.baseRefName, merged: p.state === 'MERGED', mergedAt: p.mergedAt, live: isLive, inQueue: !!p.mergeQueueEntry, mergeQueueState: p.mergeQueueEntry?.state ?? null, mergeQueuePosition: p.mergeQueueEntry?.position ?? null, ...gates }
}
// The folders where a process of ours runs now: a builder is silent in its transcript while its types or tests run.
// The command lines of this box, for the merge jobs the lead armed (busy.mjs armedJob).
const cmdlines = []
const workProcs = []
const cwds = readdirSync('/proc').filter(p => /^[0-9]+$/.test(p)).flatMap(p => {
  try {
    const cmd = readFileSync('/proc/' + p + '/cmdline', 'utf8').replace(/\0/g, ' ').trim()
    if (/merge|arm/.test(cmd)) cmdlines.push(cmd)
    if (!WORK_PROC.test(cmd)) return []
    let cwd = ''
    try { cwd = readlinkSync('/proc/' + p + '/cwd') } catch {}
    workProcs.push({ cmd, cwd })
    return cwd ? [cwd] : []
  } catch { return [] }
})
const runsIn = d => cwds.some(c => c === d || c.startsWith(d + '/'))
// 18 Dec 2026, Yura: «нужно более системно… пусть он сам узнает эту сессию». A peer session's work on a task is learned from the
// record, never written by hand: the worktree of a branch of the task's open PR, or a worktree whose folder or branch the task's own
// words name. A process in it, or a file written there in the last 10 minutes, is that session's work on the task.
const REPO = C.repoDir ?? '/home/claude/projects/the-crm'
const theWorktreesNow = ((await run('git', ['-C', REPO, 'worktree', 'list', '--porcelain'])) ?? '').split('\n\n')
  .map(b => ({ path: (b.match(/^worktree (.+)$/m) ?? [])[1], branch: (b.match(/^branch refs\/heads\/(.+)$/m) ?? [])[1] }))
  .filter(w => w.path && w.path !== REPO)
const learnedTrees = t => {
  const words = JSON.stringify([t.title, t.text, t.note, t.left, (t.steps ?? []).map(s => s.label)])
  const brs = new Set(openPrs.filter(o => (t.prs ?? []).map(String).includes(String(o.number))).map(o => o.headRefName))
  return theWorktreesNow.filter(w => !(t.trees ?? []).includes(w.path) && (brs.has(w.branch) || words.includes(w.path.split('/').pop()) || (w.branch && w.branch.length > 10 && words.includes(w.branch)))).map(w => w.path)
}
const ages = async t => {
  const out = []
  if (builders.has(t.id)) out.push({ who: 'сборщик', s: 0 })
  for (const a of t.agents ?? []) { try { const P = T.replace(/[^/]+\/tasks\/$/, ''); const f = [T, ...readdirSync(P).map(d => P + d + '/tasks/')].map(d => d + a + '.output').find(x => { try { statSync(x); return true } catch { return false } }); if (f) out.push({ who: 'сборщик', s: Math.round((Date.now() - statSync(f).mtimeMs) / 1000) }) } catch {} }
  for (const d of t.trees ?? []) if (runsIn(d)) out.push({ who: 'сборщик', s: 0 })
  for (const d of learnedTrees(t)) {
    if (runsIn(d)) { out.push({ who: 'сессия', s: 0 }); continue }
    const f = await run('bash', ['-c', 'find "$1" -path "*/node_modules" -prune -o -path "*/.git" -prune -o -path "*/.next" -prune -o -type f -mmin -10 -print -quit', '_', d])
    if (f && f.trim()) out.push({ who: 'сессия', s: 0 })
  }
  for (const d of t.dirs ?? []) if (runsIn(d)) out.push({ who: 'фронт', s: 0 })
  for (const d of t.dirs ?? []) {
    if (!existsSync(d)) continue
    const f = await run('bash', ['-c', 'find "$1" -path "*/node_modules" -prune -o -path "*/.git" -prune -o -path "*/.next" -prune -o -type f \\( -name "*.ts" -o -name "*.tsx" -o -name "*.css" -o -name "*.sql" -o -name "*.md" \\) -mmin -4 -print -quit', 'x', d])
    if (f && f.trim()) out.push({ who: 'фронт', s: 0 })
  }
  return out
}
// The record for the steps: the slow reads (database, production's commit, GitHub's compare) are kept in cache.json by steps-refresh.mjs, which runs detached; this file only reads that cache and never waits.
import { spawn } from 'node:child_process'
const provenFile = joinPath(STATE, 'proven.json'), cacheFile = joinPath(STATE, 'cache.json'), lockFile = joinPath(STATE, 'refresh.lock')
const sticky = new Set(readJson(provenFile, []))
let provenChanged = false
const cache = readJson(cacheFile, {})
const closedPr = new Set(prs.filter(n => data[n]?.state === 'CLOSED'))
// The PRs the record joined to a task in this run only (the-night-is-green carried the PRs of earlier nights).
// A task that has not run yet (new, or blocked before it ever ran) has no run: no merged PR is its proof.
const joinedNow = t => currentJoined(joined[t.id], of, runsNow.runs[t.id] ?? Infinity)
const ownOf = t => ownSteps(t, joinedNow(t), closedPr, Date.now(), C.repo)
const allSteps = live.flatMap(t => ownOf(t).map(s => ({ t, s })))
const open = allSteps.filter(x => !sticky.has(stepKey(x.s)))
const versions = [...new Set(open.map(x => x.s.migration).filter(Boolean))].sort()
const age = (p) => { try { return Date.now() - statSync(p).mtimeMs } catch { return Infinity } }
if (Date.now() - (cache.at ?? 0) > 20000 && age(lockFile) > 45000) {
  try { mkdirSync(STATE, { recursive: true }); spawn(process.execPath, [new URL('./steps-refresh.mjs', import.meta.url).pathname], { detached: true, stdio: 'ignore', env: process.env }).unref() } catch {}
}
const migs = cache.migrations ?? {}
const ctx = {
  migrations: !versions.length ? new Set() : versions.every(v => v in migs) ? new Set(versions.filter(v => migs[v])) : null,
  ancestors: new Map(prs.map(of).filter(p => p?.merged && p.mergeOid).flatMap(p => { const r = cache.anc?.[p.mergeOid] === true ? true : cache.deployed && cache.anc?.[p.mergeOid + '>' + cache.deployed] === false ? false : undefined; return r === undefined ? [] : [[p.mergeOid, r]] })),
  mail: null,
  // The nightly runs by date, read by steps-refresh.mjs; null until it has read them (a step that waits for them is then unread).
  nightly: cache.nightly ? d => cache.nightly[d] ?? 'none' : null,
  repo: C.repo,
  why: n => (gq.error ? null : miss[n] ?? null), // a whole refusal is said once, at the head of the error line
}
if (open.some(x => x.s.mail)) ctx.mail = readMail({ exists: existsSync, list: readdirSync, mtime: p => statSync(p).mtimeMs, head: p => readFileSync(p, 'utf8').slice(0, 600) }, C.mailDir, C.leadSession)
const finished = []
// When the daemon first saw each worker on a task (the start of a builder; a peer's PRs): a worker's step is done when it delivered after that.
const seenFile = joinPath(STATE, 'workers-seen.json')
const seenAll = readJson(seenFile, {}); let seenChanged = false
for (const id of Object.keys(seenAll)) if (!live.some(t => t.id === id)) { delete seenAll[id]; seenChanged = true }
// Whose each heavy process is, for the CPU guard (the-cores.mjs reads it): the PRs and the open PRs' branches of each task, the worktrees its builders' briefs name.
const where = { at: new Date().toISOString(), prs: {}, branches: {}, dirs: {} }
const answer = { at: new Date().toISOString(), ok: true, error: '', tasks: {} }
const unreadWhy = new Set()
// The count of busy, by task (busy.mjs), and what each task's open steps wait for (hold.mjs): written to busy.json, read by the turn.
const busyNow = {}, busyUnread = {}, waitOf = {}
for (const t of live) {
  const ps = [...new Set([...(t.prs ?? []), ...joinedNow(t)].map(x => prRef(x, C.repo).n).filter(Boolean))].map(of).filter(Boolean)
  for (const p of ps) where.prs[p.n] = t.id
  for (const o of openPrs) if (ps.some(p => p.n === o.number && p.state === 'OPEN') && o.headRefName) where.branches[o.headRefName] = t.id
  for (const d of workersSeenNow.get(t.id)?.dirs ?? []) where.dirs[d] = t.id
  const now = [], waits = []
  const at = new Set((await ages(t)).filter(a => a.s < 180).map(a => a.who))
  for (const who of at) now.push({ text: who + ' пишет' })
  for (const p of ps) {
    if (p.merged) { if (!p.live) now.push({ text: 'выкладка #' + p.n, since: p.mergedAt }); continue }
    if (p.state !== 'OPEN' || p.draft) continue
    if (p.check?.status === 'IN_PROGRESS') now.push({ text: 'тесты #' + p.n + shardsSaid(p.check), since: p.check.startedAt })
    else if (p.check?.conclusion === 'FAILURE') waits.push({ text: '#' + p.n + ': тесты красные' })
    else if (p.check?.status === 'QUEUED') waits.push({ text: '#' + p.n + ' ждёт места в проверке тестами' })
    if (p.review?.status === 'IN_PROGRESS') now.push({ text: 'смысловая проверка #' + p.n, since: p.review.startedAt })
    else if (p.review?.conclusion === 'FAILURE') waits.push({ text: '#' + p.n + ': смысловая проверка отказала' })
    if (p.check?.conclusion === 'SUCCESS' && p.review?.conclusion === 'SUCCESS') waits.push({ text: '#' + p.n + ' зелёный, ждёт слияния' })
    if (!p.check && !p.review && p.base !== 'main') waits.push({ text: '#' + p.n + ' ждёт другого PR' })
  }
  const own = ownOf(t)
  // A step may name a PR that is not in its task's list: it is read all the same.
  const by = new Map([...ps, ...own.map(s => s.pr ? prRef(s.pr, C.repo).n : null).filter(Boolean).map(of).filter(Boolean)].map(p => [p.n, p]))
  // The workers of the task's own steps, from the record: the live builders (the lead's, the front's), the trees and folders being written, a peer's open PR.
  const openNs = ps.filter(p => p.state === 'OPEN' && !p.draft).map(p => p.n)
  const seen = seenAll[t.id] ?? {}
  const workers = { task: t.id, builder: builders.get(t.id) ?? (at.has('сборщик') ? seen.builder?.at ?? Date.now() : null), front: frontBuilders.get(t.id) ?? (at.has('фронт') ? seen.front?.at ?? Date.now() : null), open: openNs, seen, prs: ps.map(p => ({ n: p.n, merged: p.merged, lastAt: p.lastAt })) }
  const judged = t.status === 'running' && !paused.includes(t.id)
  const { steps, proved } = proveSteps({ own, by, ctx, sticky, at, status: t.status, workers, judged })
  // The worker seen now works the first worker's step not done: that step (by its label) keeps when its latest worker began, and a peer's PRs.
  const inHand = own.find((s, i) => !s.pr && isWorker(s.by) && !steps[i].done)
  if (inHand) {
    const k = inHand.by, peer = k !== 'builder' && k !== 'front', key = inHand.label
    const since = peer ? (openNs.length ? Date.now() : null) : k === 'front' ? workers.front : workers.builder
    if (since != null && (!seen[key] || (!peer && since > seen[key].at))) { seen[key] = { ...(seen[key] ?? {}), at: peer && seen[key] ? seen[key].at : since }; seenChanged = true }
    if (peer && openNs.length) { const all = [...new Set([...(seen[key].prs ?? []), ...openNs])]; if (all.length !== (seen[key].prs ?? []).length) { seen[key].prs = all; seenChanged = true } }
  }
  if (Object.keys(seen).length) seenAll[t.id] = seen
  for (const k of proved) { sticky.add(k); provenChanged = true }
  for (const s of steps) if (s.unread && s.why) unreadWhy.add(s.why)
  // «Ждёт» is computed from the record: the first unproven step of a running task decides the line; a hand-written «left» is never read.
  const w = waitLine({ own, steps, by, builder: builders.get(t.id) ?? null, status: t.status, fresh: handFresh(t), open: ps.filter(p => p.state === 'OPEN' && !p.draft), asks: t.asks ?? [] })
  const first = steps.findIndex(s => !s.done && !s.aside)
  if (w.line && first >= 0) steps[first].label += ' — ' + w.line
  // A mark moves only while a builder transcript was written in the last 3 minutes or a gate run of its open PR runs now; else the step waits (still).
  const moving = movingOf({ builder: builders.get(t.id) ?? null, ps }) || at.has('сборщик') || at.has('фронт') // Yura 16 Dec 10:31 «глядя на меандр - все стоит»: a builder seen by its output file or a tree, or the front's dir, moves too
  stillMarks(steps, moving, w.kind)
  if (w.kind === 'wait') waits.unshift({ text: w.line })
  if (w.kind === 'builder' && !now.some(a => a.text.startsWith('Сборщик работает'))) now.unshift({ text: w.line, since: new Date(builders.get(t.id) ?? workers.builder ?? Date.now()).toISOString() })
  // A task whose every step the record proves is done; the daemon is the one writer of that field.
  // Never while a builder, the front or a gate works it, while it is on Hold or not running, or while a question to Yura is open.
  if (mayClose({ steps, builder: builders.get(t.id) ?? null, ps, status: t.status, working: moving, paused: paused.includes(t.id), asks: t.asks ?? [] })) finished.push(t.id)
  // The step in hand waits for what the record will show (a nightly run of its date, a mail not come); a peer named by «full» counts only by the lead's mail to it.
  const inHandAt = steps.findIndex(s => !s.done && !s.aside), sIn = own[inHandAt], pIn = steps[inHandAt]
  const recordWaits = !sIn || pIn.unread || pIn.red ? [] : sIn.nightly ? ['ночной прогон ' + sIn.nightly] : sIn.mail ? ['письмо от ' + sIn.mail.from] : []
  const peerName = typeof t.full?.peer === 'string' ? t.full.peer.trim() : ''
  const peer = peerName && C.mailDir ? peerWait(t, Date.now(), readPeerMail({ exists: existsSync, list: readdirSync, head: p => readFileSync(p, 'utf8').slice(0, 600) }, C.mailDir, C.leadMailbox ?? 'tommos-dev', peerName)) : null
  const taskDirs = [...new Set([...(t.trees ?? []), ...(t.dirs ?? []), ...learnedTrees(t), ...(workersSeenNow.get(t.id)?.dirs ?? [])])]
  busyNow[t.id] = busyReasons({ builder: workersSeenNow.get(t.id) ?? null, ps, deploys: dep ? deploys : [], procs: cmdlines, waits: recordWaits, peer: peer ?? (at.has('сессия') ? { kind: 'peer', text: 'a peer session works in its worktree (learned from the record)' } : null), dirs: taskDirs, workProcs })
  if (!busyNow[t.id].length) {
    // A PR of the task GitHub did not answer, or the deploys not read while a merged PR waits for its deploy: its count is not known.
    const notRead = [...new Set([...(t.prs ?? []), ...joinedNow(t)].map(x => prRef(x, C.repo).n).filter(Boolean))].filter(n => !data[n])
    if (notRead.length) busyUnread[t.id] = notRead.map(n => '#' + n + ': ' + (miss[n] ?? gq.error ?? 'не прочитан')).join(', ')
    else if (!dep && ps.some(p => p.merged && !p.live)) busyUnread[t.id] = 'the deploys were not read'
  }
  waitOf[t.id] = waitOfTask({ own, steps })
  answer.tasks[t.id] = { prs: ps.map(p => p.n), moving, reopened: reopened.find(r => r.id === t.id)?.line ?? undefined, working: moving, now, waits, steps, line: w.line ?? '', nag: !(now.length > 0) && !holdsNag(w.line) }
}
// A read that failed or came in part is never silent: the error line names what was not read (the pane counts those steps apart).
const whole = gq.error || Object.values(miss).find(w => w === 'GitHub не ответил') || ''
if (unreadWhy.size || whole) {
  const items = [...unreadWhy]
  answer.ok = false
  const head = !whole ? '' : whole === 'GitHub не ответил' ? whole : 'GitHub отказал: ' + whole.replace(/\.$/, '')
  answer.error = [head, items.length ? 'Не прочитано: ' + items.slice(0, 8).join('; ') + (items.length > 8 ? '; ещё ' + (items.length - 8) : '') : ''].filter(Boolean).join('. ')
}
answer.busy = busyNow
answer.busyUnread = busyUnread
try { mkdirSync(STATE, { recursive: true }); writeFileSync(joinPath(STATE, 'busy.json.tmp'), JSON.stringify({ at: new Date().toISOString(), tasks: busyNow, unread: busyUnread })); renameSync(joinPath(STATE, 'busy.json.tmp'), joinPath(STATE, 'busy.json')) } catch {}
// Hold by itself (hold.mjs): the file of approvals is read again right before its write, and only «paused» changes in it.
try {
  const heldFile = joinPath(STATE, 'held.json'), heldBefore = readJson(heldFile, {})
  const fy = DIR + '/' + C.approvalsFile, ytext = readFileSync(fy, 'utf8'), y2 = JSON.parse(ytext)
  const h = holdMoves({ live: live.map(t => ({ id: t.id, status: t.status })), paused: y2.paused ?? [], started: y2.started ?? [], held: heldBefore, waitOf, busy: busyNow, now: Date.now() })
  if (h.moves.length) {
    writeFileSync(fy + '.tmp', theApprovalsAfter(ytext, h.paused)); renameSync(fy + '.tmp', fy)
    const f = DIR + '/tasks.json'; const out = markHold(readFileSync(f, 'utf8'), h.moves); writeFileSync(f + '.tmp', out); renameSync(f + '.tmp', f)
    appendFileSync(DIR + '/plan.log', h.moves.map(m => new Date().toISOString() + ' ' + m.id + ': ' + m.line + '\n').join(''))
    answer.hold = h.moves
  }
  if (JSON.stringify(h.held) !== JSON.stringify(heldBefore)) { mkdirSync(STATE, { recursive: true }); writeFileSync(heldFile + '.tmp', JSON.stringify(h.held)); renameSync(heldFile + '.tmp', heldFile) }
} catch {}
try { if (finished.length) { const f = DIR + '/tasks.json'; const text = readFileSync(f, 'utf8'); const out = markDone(text, finished, new Date().toISOString()); writeFileSync(f + '.tmp', out); renameSync(f + '.tmp', f); for (const id of finished) answer.tasks[id].done = true } } catch {}
try { if (seenChanged) { mkdirSync(STATE, { recursive: true }); writeFileSync(seenFile + '.tmp', JSON.stringify(seenAll)); renameSync(seenFile + '.tmp', seenFile) } } catch {}
try { mkdirSync(STATE, { recursive: true }); writeFileSync(joinPath(STATE, 'where.json.tmp'), JSON.stringify(where)); renameSync(joinPath(STATE, 'where.json.tmp'), joinPath(STATE, 'where.json')) } catch {}
try { if (provenChanged) { mkdirSync(STATE, { recursive: true }); writeFileSync(provenFile, JSON.stringify([...sticky])) } } catch {}
try { answer.box = JSON.parse(readFileSync(DIR + '/cores.json', 'utf8')) } catch {}
console.log(JSON.stringify(answer))