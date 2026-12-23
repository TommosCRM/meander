// The plan is read from the record, never remembered (Yura, 15 Dec 18:06: «Meander обновляется в реальном времени»).
// Four things come from the record: which PRs a task has, what it waits for («Ждёт»), whether a builder works it, and «done».
// Pure but for scanBuilders, which takes its file reads as arguments, so tests give fakes.

import { openAsks, askText, isHisAsk, whomAnAskWaitsFor } from './asks.mjs'
import { prRef } from './steps.mjs'
import { fullNow } from './the-turn.mjs'
import { inCheck } from './busy.mjs'
const ID = '[A-Za-z0-9][\\w.-]*'
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ---- 1. A PR joins its task by itself ----
/** open: [{number, title, body, headRefName}]. Returns Map taskId to PR numbers. A line «Task: <id>» in the body decides;
 *  else the id named in the title or body, if exactly one task is named; else a branch named in a task's trees. */
export function joinPrs(tasks, open) {
  const out = new Map()
  const add = (id, n) => out.set(id, [...new Set([...(out.get(id) ?? []), n])])
  const ids = tasks.map(t => t.id)
  for (const p of open) {
    const body = p.body ?? '', text = (p.title ?? '') + '\n' + body
    const line = [...body.matchAll(new RegExp('^[ \\t]*Task:[ \\t]*(' + ID + ')[ \\t]*$', 'gim'))].map(m => m[1]).find(id => ids.includes(id))
    if (line) { add(line, p.number); continue }
    const named = ids.filter(id => new RegExp('(?<![\\w-])' + escapeRe(id) + '(?![\\w-])').test(text))
    if (named.length === 1) { add(named[0], p.number); continue }
    if (named.length > 1) continue
    const tree = tasks.find(t => (t.trees ?? []).some(d => d.split('/').pop() === p.headRefName))
    if (tree) add(tree.id, p.number)
  }
  return out
}

export const HAND_MS = 2 * 3600e3
/** The lead's hand words of a task (a «left» line, a front step) are true for 2 hours after the moment they were written (leftAt, else textAt). */
export const handFresh = (t, now = Date.now()) => { const at = Date.parse(t.leftAt ?? t.textAt ?? ''); return Number.isFinite(at) && now - at < HAND_MS }

/** The steps a task is proven by: its own, or the default of its PRs and «left»; plus the gates and the deploy of each joined PR no step names. */
export function ownSteps(t, joined, closed, now = Date.now(), repo = '') {
  // A hand-written «left» is read only while it is young (HAND_MS); an older one stays in the file and is not shown as true.
  const left = handFresh(t, now) ? (t.left ?? []) : []
  // A «prs» entry that is no PR of this repo is never made a step that waits for it: it stands as its own line, which the pane shows as not read.
  const refs = (t.prs ?? []).map(x => [x, prRef(x, repo)])
  const others = refs.filter(([, r]) => !r.n).map(([x]) => ({ label: String(x), pr: x }))
  const base = (t.steps ?? []).length ? [...t.steps] : [...refs.filter(([, r]) => r.n).map(([, r]) => ({ label: '#' + r.n + ' на бою', pr: r.n, is: 'live' })), ...left.map(l => ({ label: l, by: 'builder' }))]
  const named = new Set(base.filter(s => s.pr).map(s => prRef(s.pr, repo).n ?? s.pr))
  for (const o of others) if (!base.some(s => s.pr === o.pr)) base.push(o)
  for (const n of joined ?? []) {
    if (named.has(n) || closed.has(n)) continue
    base.push({ label: '#' + n + ': тесты', pr: n, is: 'check' }, { label: '#' + n + ': смысловая проверка', pr: n, is: 'review' }, { label: '#' + n + ' на бою', pr: n, is: 'live' })
  }
  return base
}

// ---- 3. A builder is seen by its transcript ----
/** The task a transcript is about: its first user message names «task: <id>» (the first line, or a line of its own). */
export function agentTaskOf(firstLine) { return agentTasksOf(firstLine)[0] ?? null }

/** The line of a transcript's first bytes that holds the builder's brief: the first message of a person. Claude Code 2.1.355 writes
 * service lines («attachment») before it (22 Dec: a live builder was counted as nobody). With no such line, the first line. */
export function briefLineOf(head) {
  const lines = String(head).split('\n')
  return lines.find(l => /"type":"user"/.test(l) && /"message":/.test(l)) ?? lines[0]
}
/** Every task a brief names: «task: a» or «task: a, b» (a builder that serves two tasks). */
export function agentTasksOf(firstLine) {
  let c
  try { const m = JSON.parse(firstLine)?.message?.content; c = typeof m === 'string' ? m : Array.isArray(m) ? m.map(x => x?.text ?? '').join('\n') : '' }
  catch { c = String(firstLine).replace(/\\n/g, '\n') }
  const m = c.slice(0, 6000).match(new RegExp('(?:^|\\n)[ \\t]*task:[ \\t]*(' + ID + '(?:[ \\t]*,[ \\t]*' + ID + ')*)', 'i'))
  // «task: the-id. Next piece…»: the full stop after the id is the sentence's.
  return m ? m[1].split(',').map(x => x.trim().replace(/[.-]+$/, '')) : []
}

// ---- The task a builder works now: the last message of its own session that names one (23 Dec 2026) ----
// Claude Code marks a message of the session that started the builder with this origin. A letter of another agent or a notification
// has another one; a file or a tool's result that quotes the mark has its quotes escaped, so its bytes are not these.
const FROM_ITS_SESSION = Buffer.from('"origin":{"kind":"coordinator"}')
const CHUNK = 4e6
/**
 * The messages of its session in a transcript that name a task: {to: the bytes read so far, said: [{ids, at (ms), dirs}]}.
 * read(from, n): a Buffer. was: the last answer. A transcript only grows (90 MB in an evening), so each look reads the new bytes alone.
 */
export function saidSince(read, size, was = null, dirsOf = () => []) {
  const out = was && was.to <= size ? { to: was.to, said: [...was.said] } : { to: 0, said: [] }
  let pos = out.to, rest = Buffer.alloc(0)
  while (pos < size) {
    const chunk = read(pos, Math.min(CHUNK, size - pos))
    if (!chunk.length) break
    pos += chunk.length
    const b = rest.length ? Buffer.concat([rest, chunk]) : chunk, end = b.lastIndexOf(10) + 1
    for (let i = b.indexOf(FROM_ITS_SESSION); i >= 0 && i < end;) {
      const stop = b.indexOf(10, i), line = b.toString('utf8', b.lastIndexOf(10, i) + 1, stop)
      let o; try { o = JSON.parse(line) } catch {}
      const at = Date.parse(o?.timestamp ?? ''), ids = o?.type === 'user' && o.origin?.kind === 'coordinator' && Number.isFinite(at) ? agentTasksOf(line) : []
      if (ids.length) out.said.push({ ids, at, dirs: dirsOf(line) })
      i = b.indexOf(FROM_ITS_SESSION, stop)
    }
    // A line that is not yet whole waits for the next look.
    rest = b.subarray(end)
    out.to = pos - rest.length
  }
  return out
}
/** What a builder works now: {ids, from (ms, null when its first line has no moment), dirs (null: its brief's)}. The last message that
 *  names a task of the plan decides, since the first message in a row about it; with no such message its brief (or retask.json) does. */
export function worksNow(p, first, said, known) {
  let began = null; try { began = Date.parse(JSON.parse(first).timestamp) || null } catch {}
  const named = (said ?? []).filter(w => w.ids.some(id => known.includes(id))), last = named.at(-1)
  if (!last) return { ids: retaskOf(p) ?? agentTasksOf(first), from: began, dirs: null }
  const same = ids => ids.join() === last.ids.join()
  let i = named.length - 1
  while (i > 0 && same(named[i - 1].ids)) i--
  if (i === 0 && same(agentTasksOf(first))) return { ids: last.ids, from: began ?? named[0].at, dirs: null, more: named.flatMap(w => w.dirs ?? []) }
  return { ids: last.ids, from: named[i].at, dirs: named.slice(i).flatMap(w => w.dirs ?? []) }
}

/** The last line of a transcript that speaks (a model's answer or a tool's result); the lines of bookkeeping after it are skipped. */
const lastSpoken = tail => String(tail).trimEnd().split('\n').reverse().find(l => /"stop_reason":|"tool_use_id":/.test(l)) ?? ''
/** The last bytes of a transcript: true when its last spoken line is an assistant message that ended its turn. */
export function endedTurn(tail) { return /"stop_reason":"end_turn"/.test(lastSpoken(tail)) }

/** fs: {list(): all transcript paths, mtime(p), head(p): the first line}. Returns Map taskId to the ms a builder began, for transcripts written in the last 3 minutes. */
/** The transcript folders of a repo: Claude Code names a folder for the session's cwd, so a session in a subfolder (front/) or a worktree beside it (the-crm-wt-…) has its own. */
export const projectDirsOf = (names, base) => names.filter(d => d === base || d.startsWith(base + '-'))

export const BUSY_MS = 30 * 60000
/**
 * The live builders, by task: Map id to {from, kinds: Set of kindOf(path)} (kindOf: the session the transcript belongs to, «builder» or «front»).
 * A transcript written in the last windowMs whose turn did not end is a builder; so is one silent up to BUSY_MS while its last
 * spoken line is a tool call or a tool's answer: a builder is silent in its transcript while its tests or its build run
 * (17 Dec 11:33–11:42: three tasks closed while their builders ran tests). A builder its session recorded as stopped
 * (fs.stoppedAt(p): the moment of a «completed», «killed» or «failed» notification of its task-id) is no builder from that
 * moment, unless it wrote again after it (resumed): 17 Dec, a builder stopped by TaskStop still held its task busy 10 minutes.
 * Each entry also names its agents (agent-<id>), for the count of busy (busy.mjs).
 * fs.said(p): the messages of its session (saidSince); known: every task of the plan, ids: the ones not done.
 */
export function scanWorkers(fs, now, ids, { windowMs = 180000, busyMs = BUSY_MS, kindOf = () => 'builder', briefOf = null, known = ids } = {}) {
  const out = new Map()
  for (const p of fs.list()) {
    let m; try { m = fs.mtime(p) } catch { continue }
    if (!(now - m <= Math.max(windowMs, fs.tail ? busyMs : 0))) continue
    let first; try { first = fs.head(p) } catch { continue }
    const w = worksNow(p, first, fs.said?.(p), known), named = w.ids.filter(id => ids.includes(id))
    if (!named.length) continue
    let tl = null
    if (fs.tail) { try { tl = fs.tail(p) } catch { tl = null } }
    // A builder that ended its turn (its last spoken line is an assistant message with stop_reason end_turn) is no builder, at once.
    if (tl != null && endedTurn(tl)) continue
    if (now - m > windowMs && !(tl != null && /"stop_reason":"tool_use"|"tool_use_id":/.test(lastSpoken(tl)))) continue
    if (fs.stoppedAt) { let s = null; try { s = fs.stoppedAt(p) } catch { s = null } if (s != null && s >= m - 2000) continue }
    const from = w.from ?? m, dirs = w.dirs ?? [...(briefOf ? briefOf(first) : []), ...(w.more ?? [])]
    const agent = String(p).split('/').pop().replace(/\.(jsonl|output)$/, '')
    for (const id of named) { const o = out.get(id) ?? { from: Infinity, kinds: new Set(), dirs: new Set(), agents: new Set() }; o.from = Math.min(o.from, from); o.kinds.add(kindOf(p)); o.agents.add(agent); for (const d of dirs) o.dirs.add(d); out.set(id, o) }
  }
  return out
}
/** Map taskId to the ms a builder began (any session's). */
export function scanBuilders(fs, now, ids, windowMs = 180000) {
  return new Map([...scanWorkers(fs, now, ids, { windowMs })].map(([id, o]) => [id, o.from]))
}

// ---- 2. «Ждёт» is computed ----
const gate = r => !r ? 'ещё нет' : r.conclusion === 'CANCELLED' ? 'отменена' : r.status === 'IN_PROGRESS' ? 'идёт' : r.status === 'QUEUED' ? 'в очереди' : r.conclusion === 'SUCCESS' ? 'прошла' : r.conclusion === 'FAILURE' ? 'упала' : 'ещё нет'
const hm = ms => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' })

/** For a running task, the first unproven step decides the line. own: the steps proven; steps: proveSteps' answer, same order.
 *  builder: the ms a builder began, or null. Returns {line, kind}; line is null when nothing is waited for. */
/** The line from the record alone: a builder seen, else the gates of an open PR, else the asks (his, then another's). null: nobody works it. */
export function computedLine({ builder, open, asks }) {
  if (builder != null) return { line: 'Сборщик работает с ' + hm(builder), kind: 'builder' }
  const p = (open ?? [])[0]
  if (p) return gatesLine(p)
  const all = openAsks(asks), his = all.find(isHisAsk)
  if (his) return { line: 'Ждёт: Юрий (' + askText(his).trim().slice(0, 80) + ')', kind: 'wait' }
  if (all.length) return { line: whomAnAskWaitsFor(all[0]).slice(0, 100), kind: 'wait' }
  return { line: null, kind: 'idle' }
}

/** «прошли 2 из 3»: the shards of the tests that passed. */
export const shardsSaid = r => r?.of > 0 ? ': прошли ' + r.passed + ' из ' + r.of : ''
/** The line of an open PR from its gates. Tests or a review that run now, with nothing refused, are work (kind «gates»), not a wait. */
export function gatesLine(p) {
  if (p.inQueue) return { line: 'Ждёт: очередь слияния, #' + p.n, kind: 'wait' }
  if (p.check?.conclusion === 'SUCCESS' && p.review?.conclusion === 'SUCCESS') return { line: 'Ждёт: слияние #' + p.n, kind: 'wait' }
  const refused = [p.check, p.review].some(r => r?.conclusion === 'FAILURE')
  if (!refused && p.check?.status === 'IN_PROGRESS') return { line: 'Идут тесты #' + p.n + shardsSaid(p.check) + (inCheck(p).some(([k]) => k === 'review') ? '; ревью: ' + gate(p.review) : ''), kind: 'gates' }
  if (!refused && p.check?.conclusion === 'SUCCESS' && p.review?.status === 'IN_PROGRESS') return { line: 'Идёт ревью #' + p.n + ', тесты прошли', kind: 'gates' }
  return { line: (refused ? 'Ждёт: починка #' : 'Ждёт: гейты по #') + p.n + ' (проверка: ' + gate(p.check) + ', ревью: ' + (p.review?.conclusion === 'FAILURE' ? 'отказало' : gate(p.review)) + ')', kind: 'wait' }
}

/** fresh: the hand words of the task are younger than 2 h; open: the task's open PRs; asks: its questions. */
export function waitLine({ own, steps, by, builder, status, fresh = true, open = [], asks = [] }) {
  if (status !== 'running') return { line: null, kind: null }
  const i = steps.findIndex(s => !s.done && !s.aside)
  if (i < 0) return computedLine({ builder, open, asks })
  const s = own[i], p = s.pr ? by.get(prRef(s.pr).n ?? s.pr) : null
  const working = builder != null ? 'Сборщик работает с ' + hm(builder) : null
  if (s.pr) {
    if (steps[i].red && working) return { line: working, kind: 'builder' }
    const n = prRef(s.pr).n ?? s.pr
    if (p?.merged) return { line: 'Ждёт: выкладка #' + n + ' на бою', kind: 'wait' }
    return gatesLine({ ...p, n })
  }
  if (s.migration) return { line: 'Ждёт: миграция ' + s.migration, kind: 'wait' }
  if (s.mail) return { line: 'Ждёт: письмо от ' + s.mail.from, kind: 'wait' }
  if (s.nightly) return { line: 'Ждёт: ночной прогон ' + s.nightly, kind: 'wait' }
  if (s.by === 'yuri') return { line: 'Ждёт: Юрий (' + s.label + ')', kind: 'wait' }
  if (s.waits === 'outside') return { line: 'Ждёт снаружи: ' + s.label, kind: 'wait' }
  // A worker's step: the record says who works it, or why nobody does (never «?»).
  const w = steps[i].worker
  if (w?.live?.since != null) return s.by === 'front' ? { line: 'Фронт работает с ' + hm(w.live.since), kind: 'front' } : { line: 'Сборщик работает с ' + hm(w.live.since), kind: 'builder' }
  if (w?.live?.pr != null) return { line: 'Ждёт: ' + s.by + ' (PR #' + w.live.pr + ')', kind: 'wait' }
  if (w?.why && working) return { line: working, kind: 'builder' }
  // Nobody at the step, but a PR of the task is in check: the task waits for its gates (23 Dec 2026, 18:39, #4151).
  const c = (open ?? []).find(p => p.inQueue || inCheck(p).length)
  if (w?.why && c) return gatesLine(c)
  if (w?.why) return { line: w.why, kind: 'wait' }
  return computedLine({ builder, open, asks })
}

// ---- Marks move only for work that moves ----
/** A task moves (its mark spins, its step pulses) only while a builder transcript was written in the last 3 minutes, or a gate run of its open PR is running now. */
export const movingOf = ({ builder, ps }) => builder != null || (ps ?? []).some(p => p.state === 'OPEN' && !p.draft && (p.check?.status === 'IN_PROGRESS' || p.review?.status === 'IN_PROGRESS'))
/** A task that does not move has no running step; the first step not done shows a wait («…») when the line says it waits, else none. kind: waitLine's. */
export function stillMarks(steps, moving, kind) {
  // The tests or the review of its PR run: the first step not done moves with them.
  if (moving && kind === 'gates') { const first = steps.find(s => !s.done && !s.aside); if (first && !first.red) { first.runs = true; first.waits = false } }
  if (moving) return steps
  for (const s of steps) s.runs = false
  if (kind === 'wait' || kind === 'front') { const first = steps.find(s => !s.done && !s.red && !s.aside); if (first) first.waits = true }
  return steps
}

// ---- 5. The nags read the computed state ----
export const holdsNag = line => /^(Ждёт:|Идут тесты|Идёт ревью|Сборщик работает|Фронт работает)/.test(line ?? '')
/** The plan check's «somebody works it»: the record sees a builder, a gate run or the front, or the line says who works or what is waited for. */
export const workedNow = lt => !!lt && (lt.working === true || lt.nag === false || /^(Сборщик работает|Фронт работает)/.test(lt.line ?? ''))

// ---- 4. A task whose every step is proven is done ----
export const allProven = steps => steps.some(s => !s.aside) && steps.every(s => s.done || s.aside)
/** Done: a running task not on Hold, every step proven, no builder or other work seen on it, no PR of it open, no question to Yura open.
 *  ps: [{state}]. The daemon closes nothing else: a new or blocked task is never closed by it (17 Dec 13:51, products-live-search). */
export const mayClose = ({ steps, builder, ps, status, working = false, paused = false, asks = [] }) =>
  status === 'running' && !paused && !working && allProven(steps) && builder == null && !(ps ?? []).some(p => p.state === 'OPEN') && !openAsks(asks).length

// ---- A run of a task: what was merged before it began is no proof of it ----
/** runs: {id: ms} the moment the daemon first saw each task running; a done task's run ends (its entry goes). */
export function runSince(runs, tasks, now) {
  const next = { ...(runs ?? {}) }; let changed = false
  for (const t of tasks) {
    if (t.status === 'running' && !(t.id in next)) { next[t.id] = now; changed = true }
    if (t.status === 'done' && t.id in next) { delete next[t.id]; changed = true }
  }
  return { runs: next, changed }
}
/** The PRs the record joined to a task that belong to this run: a PR merged before the run began is left out (the-night-is-green
 *  carried the PRs of earlier nights; products-live-search was closed by a PR merged the day before). of(n): {merged, mergedAt}|null. */
export const currentJoined = (ns, of, since) => (ns ?? []).filter(n => { const p = of(n); return !(p?.merged && !(Date.parse(p.mergedAt ?? '') >= since)) })

// ---- The plan check reads the record of a hold ----
/** Why the lead holds the merge of PR n, from the record: a merge job armed for it (procs: command lines of this box), or a fresh
 *  «full» of its task that names it. null: none. An unapplied migration is no reason by itself: a migration is applied after its merge. */
export function heldWhy({ n, task, liveSteps = [], procs = [], now = Date.now() }) {
  const job = procs.find(c => new RegExp('(merge-with-the-lock\\.sh|scripts/merge|arm-[\\w-]*)\\s*#?' + n + '\\b|arm-' + n + '\\b').test(c))
  if (job) return 'armed: ' + job.trim().split(/\s+/).find(w => /merge|arm/.test(w))?.split('/').pop()
  if (task?.full && fullNow(task, now) && new RegExp('#' + n + '\\b').test(task.full.why)) return task.full.why
  return null
}


// A builder resumed for another part of a task names its old task in its brief (18 Dec: front's ae839a67 briefed «stripe-invoices»,
// resumed for «main-invoice-system-screens», reopened the closed task and held the turn). retask.json beside this file says
// {"<agent id or its first 8+ characters>": ["<task id>", ...]}: the task a builder works now, in the place of its brief's line.
// A message of its session that names a task comes before both (worksNow): a resumed builder needs no line here any more.
import { readFileSync as __readRetask } from 'node:fs'
const __retaskFile = new URL('./retask.json', import.meta.url)
function retaskOf(p) {
  let map; try { map = JSON.parse(__readRetask(__retaskFile, 'utf8')) } catch { return null }
  const agent = String(p).split('/').pop().replace(/\.(jsonl|output)$/, '').replace(/^agent-/, '')
  for (const [k, v] of Object.entries(map ?? {})) if (k.length >= 8 && agent.startsWith(k.replace(/^agent-/, ''))) return Array.isArray(v) ? v : [v]
  return null
}

// ---- 6. The record reopens a task that went on after its doneAt ----
/** fs: {list(), mtime(p), head(p), said(p)}. The builders (any age, written after since) as [{id, start, mtime}]; head may be cached by the caller. */
export function agentsSince(fs, since, ids, known = ids) {
  const out = []
  for (const p of fs.list()) {
    let m; try { m = fs.mtime(p) } catch { continue }
    if (!(m > since)) continue
    let first; try { first = fs.head(p) } catch { continue }
    const w = worksNow(p, first, fs.said?.(p), known)
    for (const id of w.ids) if (ids.includes(id)) out.push({ id, start: w.from ?? m, mtime: m })
  }
  return out
}
const GRACE_MS = 180000
/** t: a task with doneAt. agents: agentsSince's answer; prs: [{number, body, created (ms)}]. Returns {by:'builder', at} or {by:'pr', at, pr} (the earliest), else null.
 *  A builder counts when it began after doneAt, or kept writing more than 3 minutes after it; a PR when its body has the line «Task: <id>» and it was opened after doneAt. */
export function reopenWhy(t, { agents, prs }) {
  const done = Date.parse(t.doneAt ?? '')
  if (t.status !== 'done' || !Number.isFinite(done)) return null
  const line = new RegExp('^[ \\t]*Task:[ \\t]*' + escapeRe(t.id) + '[ \\t]*$', 'im')
  const found = []
  for (const a of agents ?? []) if (a.id === t.id && (a.start > done || a.mtime > done + GRACE_MS)) found.push({ by: 'builder', at: Math.max(a.start, done) })
  for (const p of prs ?? []) if (p.created > done && line.test(p.body ?? '')) found.push({ by: 'pr', at: p.created, pr: p.number })
  return found.sort((a, b) => a.at - b.at)[0] ?? null
}
export const reopenLine = why => 'открыта снова: ' + (why.by === 'pr' ? 'PR #' + why.pr : 'сборщик ' + hm(why.at))
/** The text of tasks.json with the tasks reopened: running, no doneAt, the line first in the note (one such line only). reopened: [{id, line}]. */
export function markReopened(text, reopened) {
  if (!reopened.length) return text
  const all = JSON.parse(text), by = new Map(reopened.map(r => [r.id, r.line]))
  for (const t of all) if (by.has(t.id) && t.status === 'done') {
    t.status = 'running'; delete t.doneAt
    t.note = by.get(t.id) + (t.note ? '. ' + String(t.note).replace(/^открыта снова: [^.]*\.\s*/, '') : '')
  }
  return JSON.stringify(all, null, 1)
}

/** The text of tasks.json with the finished tasks' status set to done (and doneAt); the rest as it was. */
export function markDone(text, ids, at) {
  if (!ids.length) return text
  const all = JSON.parse(text)
  for (const t of all) if (ids.includes(t.id) && t.status !== 'done') { t.status = 'done'; t.doneAt = at }
  return JSON.stringify(all, null, 1)
}
