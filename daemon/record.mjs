// The plan is read from the record, never remembered (Yura, 15 Dec 18:06: «Meander обновляется в реальном времени»).
// Four things come from the record: which PRs a task has, what it waits for («Ждёт»), whether a builder works it, and «done».
// Pure but for scanBuilders, which takes its file reads as arguments, so tests give fakes.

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

/** The steps a task is proven by: its own, or the default of its PRs and «left»; plus the gates and the deploy of each joined PR no step names. */
export function ownSteps(t, joined, closed) {
  const base = (t.steps ?? []).length ? [...t.steps] : [...(t.prs ?? []).map(n => ({ label: '#' + n + ' на бою', pr: n, is: 'live' })), ...(t.left ?? []).map(l => ({ label: l, by: 'builder' }))]
  const named = new Set(base.filter(s => s.pr).map(s => s.pr))
  for (const n of joined ?? []) {
    if (named.has(n) || closed.has(n)) continue
    base.push({ label: '#' + n + ': тесты', pr: n, is: 'check' }, { label: '#' + n + ': смысловая проверка', pr: n, is: 'review' }, { label: '#' + n + ' на бою', pr: n, is: 'live' })
  }
  return base
}

// ---- 3. A builder is seen by its transcript ----
/** The task a transcript is about: its first user message names «task: <id>» (the first line, or a line of its own). */
export function agentTaskOf(firstLine) {
  let c
  try { const m = JSON.parse(firstLine)?.message?.content; c = typeof m === 'string' ? m : Array.isArray(m) ? m.map(x => x?.text ?? '').join('\n') : '' }
  catch { c = String(firstLine).replace(/\\n/g, '\n') }
  const m = c.slice(0, 6000).match(new RegExp('(?:^|\\n)[ \\t]*task:[ \\t]*(' + ID + ')', 'i'))
  return m ? m[1] : null
}

/** fs: {list(): all transcript paths, mtime(p), head(p): the first line}. Returns Map taskId to the ms a builder began, for transcripts written in the last 3 minutes. */
export function scanBuilders(fs, now, ids, windowMs = 180000) {
  const out = new Map()
  for (const p of fs.list()) {
    let m; try { m = fs.mtime(p) } catch { continue }
    if (!(now - m <= windowMs)) continue
    let first; try { first = fs.head(p) } catch { continue }
    const id = agentTaskOf(first)
    if (!id || !ids.includes(id)) continue
    let from = m; try { const ts = Date.parse(JSON.parse(first).timestamp); if (ts) from = ts } catch {}
    out.set(id, Math.min(out.get(id) ?? Infinity, from))
  }
  return out
}

// ---- 2. «Ждёт» is computed ----
const gate = r => !r ? 'ещё нет' : r.status === 'IN_PROGRESS' ? 'идёт' : r.status === 'QUEUED' ? 'в очереди' : r.conclusion === 'SUCCESS' ? 'прошла' : r.conclusion === 'FAILURE' ? 'упала' : 'ещё нет'
const hm = ms => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' })

/** For a running task, the first unproven step decides the line. own: the steps proven; steps: proveSteps' answer, same order.
 *  builder: the ms a builder began, or null. Returns {line, kind}; line is null when nothing is waited for. */
export function waitLine({ own, steps, by, builder, status }) {
  if (status !== 'running') return { line: null, kind: null }
  const i = steps.findIndex(s => !s.done)
  if (i < 0) return { line: null, kind: null }
  const s = own[i], p = s.pr ? by.get(s.pr) : null
  const working = builder != null ? 'Сборщик работает с ' + hm(builder) : null
  if (s.pr) {
    if (steps[i].red && working) return { line: working, kind: 'builder' }
    if (p?.merged) return { line: 'Ждёт: выкладка #' + s.pr + ' на бою', kind: 'wait' }
    return { line: 'Ждёт: гейты по #' + s.pr + ' (проверка: ' + gate(p?.check) + ', ревью: ' + gate(p?.review) + ')', kind: 'wait' }
  }
  if (s.migration) return { line: 'Ждёт: миграция ' + s.migration, kind: 'wait' }
  if (s.mail) return { line: 'Ждёт: письмо от ' + s.mail.from, kind: 'wait' }
  if (s.by === 'yuri') return { line: 'Ждёт: Юрий (' + s.label + ')', kind: 'wait' }
  if (s.by === 'front') return { line: 'Фронт: ' + s.label.replace(/^Фронт:\s*/i, ''), kind: 'front' }
  return working ? { line: working, kind: 'builder' } : { line: null, kind: 'idle' }
}

// ---- 5. The nags read the computed state ----
export const holdsNag = line => /^(Ждёт:|Сборщик работает)/.test(line ?? '')

// ---- 4. A task whose every step is proven is done ----
export const allProven = steps => steps.length > 0 && steps.every(s => s.done)

/** The text of tasks.json with the finished tasks' status set to done (and doneAt); the rest as it was. */
export function markDone(text, ids, at) {
  if (!ids.length) return text
  const all = JSON.parse(text)
  for (const t of all) if (ids.includes(t.id) && t.status !== 'done') { t.status = 'done'; t.doneAt = at }
  return JSON.stringify(all, null, 1)
}
