// Busy is counted from the record, never written (Yura, 17 Dec 2026: four times the lead's hand «full» was false minutes later
// and held another session's builder). A task is busy — it passes the turn on — while the record shows a serial step of it in
// work; it stops being busy the minute none holds:
//   - a live builder of the task (record.mjs scanWorkers: a transcript of the lead's or the front's session whose turn has not
//     ended and that its session has not recorded as stopped, written in the last 3 minutes or silent up to 30 in a tool call);
//   - an open PR of the task whose gates' verdicts are in progress (check or review queued or running);
//   - an open PR of the task in GitHub's merge queue, in any state (queued, awaiting checks, mergeable): it waits for the queue;
//   - a deploy of its merged PR in progress (a deploy run created after the merge that has not completed);
//   - a merge job of the lead armed for its PR (a process of this box whose command names the PR).
//   - the step in hand waits for a nightly run of a date or for a mail that has not come;
//   - a wait for a peer session named by the hand «full» AND shown by the record: the lead's mail to it with no answer (peerWait).
// A hand mark alone never passes the turn on.
// plan-live.mjs counts and writes the record (stateDir/busy.json); the turn (the-turn.mjs) reads it.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const PEER_WHY_MIN = 20
/** The hook reads a record of busy at most this old; older, it asks plan-live for a new one, and refuses if none comes. */
export const BUSY_FRESH_MS = 45000

const hm = ms => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' })
/** «a1b2c3d4…» from «agent-a1b2c3d4e5f6.jsonl» (or the id itself). */
export const shortAgent = id => String(id).replace(/^.*\//, '').replace(/\.(jsonl|output)$/, '').replace(/^agent-/, '').slice(0, 8) + '…'
// A check run of GitHub (GraphQL): QUEUED, IN_PROGRESS, WAITING, PENDING, REQUESTED until COMPLETED.
const inProgress = r => !!r && typeof r.status === 'string' && r.status !== 'COMPLETED'

const CI_V2 = /^(CI v2 required verdict|gate-trigger|CI shard \d+\/\d+|Production Next\.js build \(merge_group \/ ci-v2-build\)|Real Postgres 17 migration proof \(UP -> PROOF -> DOWN -> UP\)|Postgres 17 connectivity check)$/
const VERDICT = 'CI v2 required verdict', SHARD = /^CI shard (\d+)\/(\d+)$/, REFUSED = /^(FAILURE|TIMED_OUT|STARTUP_FAILURE|ACTION_REQUIRED)$/
/** One run for a name: the one that waits or runs, else the newest one that ended. A skipped run says nothing. */
const oneOf = (runs, name) => { const rs = runs.filter(r => r.name === name && r.conclusion !== 'SKIPPED'); return rs.find(inProgress) ?? rs.sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))[0] ?? null }
/**
 * The tests of a head are CI v2 alone. Of its suites (a label or a second start makes a new one) the one that waits or runs decides,
 * else the one that began last. Red as soon as a shard, a job or the verdict failed; green only by the verdict; between the last shard and
 * the verdict no run is open, but the suite is not complete: that is still a run. A verdict that failed because a run was cancelled is no
 * red. {status, conclusion, startedAt, passed, of}: how many shards passed, of how many.
 */
function testsOf(suites) {
  const cis = suites.map(s => ({ s, runs: (s.checkRuns?.nodes ?? []).filter(r => CI_V2.test(r.name ?? '') && r.conclusion !== 'SKIPPED') })).filter(x => x.runs.length)
    .map(x => ({ runs: x.runs, open: inProgress(x.s) || x.runs.some(inProgress), from: x.runs.map(r => r.startedAt).filter(Boolean).sort()[0] ?? '~' }))
  const ci = cis.sort((a, b) => b.open - a.open || b.from.localeCompare(a.from))[0]
  if (!ci) return null
  const runs = [...new Set(ci.runs.map(r => r.name))].map(n => oneOf(ci.runs, n)), verdict = runs.find(r => r.name === VERDICT), shards = runs.filter(r => SHARD.test(r.name))
  const cancelled = runs.some(r => r.conclusion === 'CANCELLED')
  const out = { startedAt: shards.map(r => r.startedAt).filter(Boolean).sort()[0] ?? null, passed: shards.filter(r => r.conclusion === 'SUCCESS').length, of: Math.max(shards.length, ...shards.map(r => Number(SHARD.exec(r.name)[2]))) }
  if (runs.some(r => r !== verdict && REFUSED.test(r.conclusion ?? '')) || (REFUSED.test(verdict?.conclusion ?? '') && !cancelled)) return { status: 'COMPLETED', conclusion: 'FAILURE', ...out }
  if (ci.open) return { status: out.passed || runs.some(r => r.status === 'IN_PROGRESS') ? 'IN_PROGRESS' : 'QUEUED', conclusion: null, ...out }
  return { status: 'COMPLETED', conclusion: verdict?.conclusion === 'SUCCESS' ? 'SUCCESS' : cancelled ? 'CANCELLED' : null, ...out }
}
/** The review of a head is both reviews, «review» and «semantic-review»: refused when either refused, passed only when both passed. */
function reviewOf(runs) {
  const both = ['review', 'semantic-review'].map(n => oneOf(runs, n)), seen = both.filter(Boolean)
  if (!seen.length) return null
  const open = seen.filter(inProgress), startedAt = seen.map(r => r.startedAt).filter(Boolean).sort()[0] ?? null
  if (seen.some(r => REFUSED.test(r.conclusion ?? ''))) return { status: 'COMPLETED', conclusion: 'FAILURE', startedAt }
  if (open.length) return { status: open.find(r => r.status === 'IN_PROGRESS')?.status ?? open[0].status, conclusion: null, startedAt }
  return { status: 'COMPLETED', conclusion: both.every(r => r?.conclusion === 'SUCCESS') ? 'SUCCESS' : null, startedAt }
}
/**
 * The gates of a PR's head from GitHub's check suites ([{status, checkRuns: {nodes}}]): {check: the tests, review: the review}. Every
 * reader (the line, the steps, the count of busy, the pane) takes them from here. The run named «check» is the old gates' own: it holds
 * no merge (the ruleset asks for CI v2's verdict and semantic-review), so it is not read (23 Dec 2026, 20:24: #4157 «тесты красные»).
 */
export const gatesOf = suites => ({ check: testsOf(suites ?? []), review: reviewOf((suites ?? []).flatMap(s => s.checkRuns?.nodes ?? [])) })
/** The gates of a PR that wait or run now: [[name, run]]. */
export const inCheck = p => [['tests', p.check], ['review', p.review]].filter(([, r]) => inProgress(r))

/** A merge job armed for PR n: a command of this box that is a merge or arm script and names n as a whole number. */
const JOB = /(merge-with-the-lock\.sh|scripts\/merge\b|(^|[\/\s])arm[\w-]*|[\w-]*then-merge[\w-]*)/
export function armedJob(n, procs) {
  const num = new RegExp('(^|[^0-9])' + n + '([^0-9]|$)')
  const c = (procs ?? []).find(c => JOB.test(c) && num.test(c) && !/^\S*\b(grep|rg|ps|pgrep)\b/.test(c))
  return c ? (c.trim().split(/\s+/).find(w => /merge|arm/.test(w)) ?? c.trim()).split('/').pop() : null
}

/** A review / judge / check process running inside a task's worktree (matched by cwd or cmdline path). */
export const WORK_PROC = /(review-before-push|the-fast-judges|\bclaude\s+-p\b|vitest|\btsc\b|eslint|playwright)/
export function worktreeProc(dirs, procEntries) {
  const clean = (dirs ?? []).filter(d => typeof d === 'string' && d.length > 1)
  if (!clean.length || !(procEntries ?? []).length) return null
  for (const p of procEntries) {
    const cmd = typeof p === 'string' ? p : String(p?.cmd ?? '')
    const cwd = typeof p === 'string' ? '' : String(p?.cwd ?? '')
    if (!cmd || /^\S*\b(grep|rg|ps|pgrep)\b/.test(cmd.trim())) continue
    const m = WORK_PROC.exec(cmd)
    if (!m) continue
    const hit = clean.find(d => cwd === d || cwd.startsWith(d + '/') || cmd.includes(d + '/') || cmd.includes(d + ' ') || cmd.endsWith(d))
    if (hit) {
      return { proc: m[1].replace(/\s+/g, ' '), tree: hit.split('/').filter(Boolean).pop() || hit }
    }
  }
  return null
}

/**
 * The reasons the record holds a task busy: [{kind, text, since?, pr?}]; [] when nothing works it.
 * builder: scanWorkers' entry of the task ({from, agents}) or null. ps: the task's PRs as plan-live reads them
 * ({n, state, draft, merged, live, mergedAt, check, review}: gatesOf). deploys: the deploy runs ({status, createdAt}). procs: command lines.
 * waits: what the step in hand waits for by the record (a nightly date, a mail). peer: peerWait's answer.
 * dirs: the task's worktrees (trees, dirs, learnedTrees, builder dirs). workProcs: [{cmd, cwd}] from /proc.
 */
export function busyReasons({ builder = null, ps = [], deploys = [], procs = [], waits = [], peer = null, dirs = [], workProcs = [] } = {}) {
  const out = []
  // The step in hand waits for something the record will show: a nightly run of a date, a mail not come yet.
  for (const w of waits ?? []) out.push({ kind: 'waits', text: 'waits for ' + w })
  if (peer) out.push(peer)
  if (builder) out.push({ kind: 'builder', n: new Set([...(builder.agents ?? [])].map(shortAgent)).size || 1, since: builder.from, text: 'builder ' + ([...(builder.agents ?? [])].map(shortAgent).join(', ') || '?') + ' since ' + hm(builder.from) })
  const wp = worktreeProc(dirs, workProcs)
  if (wp) out.push({ kind: 'review', text: wp.proc + ' in ' + wp.tree })
  for (const p of ps ?? []) {
    if (p.state === 'OPEN' && !p.draft) {
      if (p.inQueue) {
        const place = Number.isFinite(p.mergeQueuePosition) ? 'position ' + p.mergeQueuePosition + ', ' : ''
        out.push({ kind: 'gates', pr: p.n, text: 'PR #' + p.n + ' in the merge queue (' + place + String(p.mergeQueueState ?? 'QUEUED').toLowerCase() + ')' })
      } else {
        const g = inCheck(p)
        if (g.length) out.push({ kind: 'gates', pr: p.n, text: 'PR #' + p.n + ' in check (' + g.map(([k, r]) => k + ' ' + r.status.toLowerCase()).join(', ') + ')' })
      }
    }
    if (p.merged && !p.live && p.mergedAt) {
      // The deploy of its merge: the first deploy run created at or after the merge (5 s of clock), while it has not completed.
      const at = Date.parse(p.mergedAt) - 5000
      const d = [...(deploys ?? [])].filter(d => Date.parse(d.createdAt) >= at).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0]
      if (d && d.status !== 'completed') out.push({ kind: 'deploy', pr: p.n, text: 'deploy of #' + p.n + ' ' + String(d.status).replace(/_/g, ' ') })
    }
    const job = p.n ? armedJob(p.n, procs) : null
    if (job) out.push({ kind: 'armed', pr: p.n, text: 'merge job of #' + p.n + ' armed (' + job + ')' })
  }
  return out
}

export const NOT_BUSY = 'not busy: nobody works, no PR in check, no deploy in progress, no merge job armed'
/** What the count says, in the words of the hook's refusal. */
export const busySaid = reasons => (reasons ?? []).length ? 'busy: ' + reasons.map(r => r.text).join('; ') : NOT_BUSY

/**
 * The one case the hand «full» is read: a wait for a peer session (toyto) that leaves no other record on this box. The hand only
 * names it ({why: 20+ characters, peer}); the record must show it: a mail of the lead to that peer in the last 24 hours, with no
 * mail of the peer to the lead after it. A «full» with no such mail — «waits for front's free place», «one builder in one
 * branch» — passes nothing on (17 Dec 18:11: five such marks undid the CPU guard's order pause).
 * mail: readPeerMail's answer for the peer ({sent: {id, at}|null, answered}), or null when the mail could not be read.
 */
export const PEER_MAIL_MS = 24 * 3600e3
export function peerWait(t, now = Date.now(), mail = null) {
  const f = t?.full
  if (!f || typeof f !== 'object') return null
  const peer = typeof f.peer === 'string' ? f.peer.trim() : ''
  if (!peer || /^(lead|builder|front|yuri|yura|юра|юрий|tommos-dev)$/i.test(peer)) return null
  if (typeof f.why !== 'string' || f.why.trim().length < PEER_WHY_MIN) return null
  if (!mail?.sent || mail.answered || !(now - mail.sent.at <= PEER_MAIL_MS)) return null
  return { kind: 'peer', text: 'waits for ' + peer + ': mail ' + mail.sent.id + ' sent ' + hm(mail.sent.at) + ', no answer yet (' + f.why.trim().slice(0, 80) + ')' }
}

/** The headers of a mail file of the agents' mail (id, from, to, date). */
export const mailHead = text => Object.fromEntries(String(text).split('\n').slice(0, 12).map(l => /^([a-z-]+):\s*(.*)$/.exec(l)).filter(Boolean).map(m => [m[1], m[2].trim()]))
/**
 * The latest mail of the lead (lead: its mailbox, tommos-dev) to a peer, and whether the peer wrote to the lead after it.
 * fs: {exists, list, head(path): text}. Folders: <mailDir>/<box>/{new,work,done}. Returns {sent: {id, at}|null, answered} or null.
 */
export function readPeerMail(fs, mailDir, lead, peer) {
  try {
    const mails = box => ['new', 'work', 'done'].flatMap(d => { const dir = mailDir + '/' + box + '/' + d; return fs.exists(dir) ? fs.list(dir).filter(f => f.endsWith('.md')).map(f => mailHead(fs.head(dir + '/' + f))) : [] })
    const at = m => Date.parse(m.date ?? '')
    const sent = mails(peer).filter(m => m.from === lead && Number.isFinite(at(m))).sort((a, c) => at(c) - at(a))[0]
    if (!sent) return { sent: null, answered: false }
    const answered = mails(lead).some(m => m.from === peer && at(m) > at(sent))
    return { sent: { id: sent.id ?? '?', at: at(sent) }, answered }
  } catch { return null }
}

/**
 * Resolve a subagent transcript (or a `.output` symlink pointing to one) to its parent session transcript and agent id.
 * Returns `{ parent, id }` or null if `p` does not resolve to a `<session>/subagents/agent-<id>.jsonl` file.
 */
export function subagentParentOf(p, resolveReal = x => x) {
  let real = String(p ?? '')
  try { real = resolveReal(real) } catch {}
  const m = /^(.*)\/([^/]+)\/subagents\/(?:agent-)?([^/]+)\.jsonl$/.exec(real)
  return m ? { parent: m[1] + '/' + m[2] + '.jsonl', id: m[3] } : null
}

/**
 * When a session recorded that its agent stopped: the latest notification in the session's transcript (its tail) that names the
 * agent's task-id with a status that ends it (completed, killed, failed, stopped). ms, or null when none. The moment is the line's
 * «timestamp», or the at=… of the event a REPL-mode session wraps it in; a notification with no moment reads as 0 (it ends nothing).
 */
export function stoppedAtOf(tail, id) {
  const s = String(tail ?? ''), key = '<task-id>' + id + '</task-id>'
  let best = null, i = s.indexOf(key)
  while (i >= 0) {
    const after = s.slice(i, i + 600)
    if (/<status>(completed|killed|failed|stopped)<\/status>/.test(after)) {
      const lineStart = s.lastIndexOf('\n', i) + 1
      const before = s.slice(lineStart, i)
      const times = [...before.matchAll(/(?:"timestamp":"|at=\\?")([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z)/g)].map(m => Date.parse(m[1])).filter(Number.isFinite)
      const lineEnd = s.indexOf('\n', i), rest = s.slice(i, lineEnd < 0 ? undefined : lineEnd)
      const own = times.length ? times[times.length - 1] : Date.parse(/"timestamp":"([^"]+)"/.exec(rest)?.[1] ?? '')
      const at = Number.isFinite(own) ? own : 0
      best = best == null ? at : Math.max(best, at)
    }
    i = s.indexOf(key, i + key.length)
  }
  return best
}

// ---- The record file: plan-live writes it, the hook and the CPU guard read it ----
export const stateDirOf = (env = process.env) => {
  try { const C = JSON.parse(readFileSync(env.MEANDER_CONFIG ?? join(homedir(), '.config/meander/config.json'), 'utf8')); return C.stateDir ?? join(homedir(), '.local/state/meander') } catch { return join(homedir(), '.local/state/meander') }
}
export const busyFileOf = (env = process.env) => env.MEANDER_BUSY ?? join(stateDirOf(env), 'busy.json')

/** { busy: {id: reasons}, unread: {id: why}, at } from the record, or { why } when it could not be read or is older than freshMs. */
export function readBusyRecord(file, now = Date.now(), freshMs = BUSY_FRESH_MS) {
  let j
  try { j = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { return { why: 'the record of busy (' + file + ') could not be read: ' + (e?.code ?? e?.message ?? e) } }
  const at = Date.parse(j?.at ?? '')
  if (!Number.isFinite(at) || !j?.tasks || typeof j.tasks !== 'object') return { why: 'the record of busy (' + file + ') has no moment or no tasks' }
  if (now - at > freshMs) return { why: 'the record of busy is ' + Math.round((now - at) / 1000) + ' s old (plan-live wrote it at ' + hm(at) + ')' }
  return { busy: j.tasks, unread: j.unread ?? {}, at }
}
