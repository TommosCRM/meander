// The plan is read from the record, never remembered (Yura, 15 Dec 18:06: «Meander обновляется в реальном времени»).
// Four things come from the record: which PRs a task has, what it waits for («Ждёт»), whether a builder works it, and «done».
// Pure but for scanBuilders, which takes its file reads as arguments, so tests give fakes.

import { openAsks, askText } from './asks.mjs'
import { prRef } from './steps.mjs'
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

/** Every task a brief names: «task: a» or «task: a, b» (a builder that serves two tasks). */
export function agentTasksOf(firstLine) {
  let c
  try { const m = JSON.parse(firstLine)?.message?.content; c = typeof m === 'string' ? m : Array.isArray(m) ? m.map(x => x?.text ?? '').join('\n') : '' }
  catch { c = String(firstLine).replace(/\\n/g, '\n') }
  const m = c.slice(0, 6000).match(new RegExp('(?:^|\\n)[ \\t]*task:[ \\t]*(' + ID + '(?:[ \\t]*,[ \\t]*' + ID + ')*)', 'i'))
  return m ? m[1].split(',').map(x => x.trim()) : []
}

/** The last bytes of a transcript: true when its last line is an assistant message that ended its turn. */
export function endedTurn(tail) {
  const s = String(tail).trimEnd(), line = s.slice(s.lastIndexOf('\n') + 1)
  return /"stop_reason":"end_turn"/.test(line)
}

/** fs: {list(): all transcript paths, mtime(p), head(p): the first line}. Returns Map taskId to the ms a builder began, for transcripts written in the last 3 minutes. */
/** The transcript folders of a repo: Claude Code names a folder for the session's cwd, so a session in a subfolder (front/) or a worktree beside it (the-crm-wt-…) has its own. */
export const projectDirsOf = (names, base) => names.filter(d => d === base || d.startsWith(base + '-'))

export function scanBuilders(fs, now, ids, windowMs = 180000) {
  const out = new Map()
  for (const p of fs.list()) {
    let m; try { m = fs.mtime(p) } catch { continue }
    if (!(now - m <= windowMs)) continue
    let first; try { first = fs.head(p) } catch { continue }
    const named = agentTasksOf(first).filter(id => ids.includes(id))
    if (!named.length) continue
    // A builder that ended its turn (its last line is an assistant message with stop_reason end_turn) is no builder, at once.
    if (fs.tail) { let tl; try { tl = fs.tail(p) } catch { tl = null } if (tl != null && endedTurn(tl)) continue }
    let from = m; try { const ts = Date.parse(JSON.parse(first).timestamp); if (ts) from = ts } catch {}
    for (const id of named) out.set(id, Math.min(out.get(id) ?? Infinity, from))
  }
  return out
}

// ---- 2. «Ждёт» is computed ----
const gate = r => !r ? 'ещё нет' : r.status === 'IN_PROGRESS' ? 'идёт' : r.status === 'QUEUED' ? 'в очереди' : r.conclusion === 'SUCCESS' ? 'прошла' : r.conclusion === 'FAILURE' ? 'упала' : 'ещё нет'
const hm = ms => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' })

/** For a running task, the first unproven step decides the line. own: the steps proven; steps: proveSteps' answer, same order.
 *  builder: the ms a builder began, or null. Returns {line, kind}; line is null when nothing is waited for. */
/** The line from the record alone: a builder seen, else the gates of an open PR, else the asks (a person's question). null: nobody works it. */
export function computedLine({ builder, open, asks }) {
  if (builder != null) return { line: 'Сборщик работает с ' + hm(builder), kind: 'builder' }
  const p = (open ?? [])[0]
  if (p) return { line: p.check?.conclusion === 'SUCCESS' && p.review?.conclusion === 'SUCCESS' ? 'Ждёт: слияние #' + p.n : 'Ждёт: гейты по #' + p.n + ' (проверка: ' + gate(p.check) + ', ревью: ' + gate(p.review) + ')', kind: 'wait' }
  const a = openAsks(asks).map(askText).find(x => x.trim())
  if (a) return { line: 'Ждёт: Юрий (' + a.trim().slice(0, 80) + ')', kind: 'wait' }
  return { line: null, kind: 'idle' }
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
    return { line: 'Ждёт: гейты по #' + n + ' (проверка: ' + gate(p?.check) + ', ревью: ' + gate(p?.review) + ')', kind: 'wait' }
  }
  if (s.migration) return { line: 'Ждёт: миграция ' + s.migration, kind: 'wait' }
  if (s.mail) return { line: 'Ждёт: письмо от ' + s.mail.from, kind: 'wait' }
  if (s.by === 'yuri') return { line: 'Ждёт: Юрий (' + s.label + ')', kind: 'wait' }
  if (s.by === 'front' && fresh) return { line: 'Фронт: ' + s.label.replace(/^Фронт:\s*/i, ''), kind: 'front' }
  return computedLine({ builder, open, asks })
}

// ---- Marks move only for work that moves ----
/** A task moves (its mark spins, its step pulses) only while a builder transcript was written in the last 3 minutes, or a gate run of its open PR is running now. */
export const movingOf = ({ builder, ps }) => builder != null || (ps ?? []).some(p => p.state === 'OPEN' && !p.draft && (p.check?.status === 'IN_PROGRESS' || p.review?.status === 'IN_PROGRESS'))
/** A task that does not move has no running step; the first step not done shows a wait («…») when the line says it waits, else none. kind: waitLine's. */
export function stillMarks(steps, moving, kind) {
  if (moving) return steps
  for (const s of steps) s.runs = false
  if (kind === 'wait' || kind === 'front') { const first = steps.find(s => !s.done && !s.red && !s.aside); if (first) first.waits = true }
  return steps
}

// ---- 5. The nags read the computed state ----
export const holdsNag = line => /^(Ждёт:|Сборщик работает)/.test(line ?? '')

// ---- 4. A task whose every step is proven is done ----
export const allProven = steps => steps.some(s => !s.aside) && steps.every(s => s.done || s.aside)
/** Done: every step proven, no builder works it, and no PR of it is open. ps: [{state}]. */
export const mayClose = ({ steps, builder, ps }) => allProven(steps) && builder == null && !(ps ?? []).some(p => p.state === 'OPEN')

// ---- 6. The record reopens a task that went on after its doneAt ----
/** fs: {list(), mtime(p), head(p)}. The builders (any age, written after since) as [{id, start, mtime}]; head may be cached by the caller. */
export function agentsSince(fs, since, ids) {
  const out = []
  for (const p of fs.list()) {
    let m; try { m = fs.mtime(p) } catch { continue }
    if (!(m > since)) continue
    let first; try { first = fs.head(p) } catch { continue }
    const named = agentTasksOf(first).filter(id => ids.includes(id))
    if (!named.length) continue
    let start = m; try { const ts = Date.parse(JSON.parse(first).timestamp); if (ts) start = ts } catch {}
    for (const id of named) out.push({ id, start, mtime: m })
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
