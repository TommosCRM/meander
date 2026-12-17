// A step is done because the record says so, never because the lead remembered: the proof of each kind of step.
// Pure but for the readers at the bottom, which take their tools (a shell, a fetch, a clock) as arguments, so tests give fakes.
//
// The conditions a step of tasks.json may carry (one per step):
//   {pr:N, is:'check'|'review'|'open'|'merged'|'live'}  GitHub: the check or the review passed, the PR merged, or merged AND on the commit production serves
//   {migration:'YYYYMMDDHHMMSS'}                         a row in supabase_migrations.schema_migrations
//   {mail:{from:'wintermute', since:'ISO', to?:'lead'}}  a file from that sender, newer than `since`, in mailDir/<to>/{new,done}
//   {nightly:'YYYY-MM-DD'}                               the nightly workflow's run of that London date concluded «success»
//   {by:'yuri'}                                          what only he can do: done only when `done: true` is set by hand
//   {waits:'outside', label}                             a wait for something outside us (Meta's approval, a customer): done only
//                                                        when `done: true` is set by hand, or by its own condition if it has one;
//                                                        a task whose only open steps wait outside goes to Hold by itself (hold.mjs)
//   {by:'builder'|'front'|<peer>}                        a worker's step: it runs while the worker is seen in the record, waits with
//                                                        its reason while none is, and is done when the worker delivered (workerProof)
// A step with none of them and no `done` is «unproven»: the lead's memory is all it has ({by:'lead'} too: the lead writes no such step).

export const MIGRATION = /^[0-9]{14}$/
export const NIGHTLY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/
/** A worker of a step: the lead's builder, the front's, or a peer session (toyto); never Yura, never the lead itself. */
export const isWorker = by => typeof by === 'string' && by !== '' && by !== 'yuri' && by !== 'lead'

/**
 * What a «pr» of tasks.json names, checked at the edge before it reaches a query: { n } for a PR of this repo (12, "#12",
 * "12", "repo#12", "owner/repo#12"), { foreign } for a PR of another repo ("tommos-site#389"), { bad } for anything else.
 */
export function prRef(x, repo = '') {
  if (Number.isInteger(x) && x > 0) return { n: x }
  if (typeof x === 'string') {
    const s = x.trim()
    let m = /^#?([1-9][0-9]*)$/.exec(s)
    if (m) return { n: Number(m[1]) }
    m = /^(?:([A-Za-z0-9_.-]+)\/)?([A-Za-z0-9_.-]+)#([1-9][0-9]*)$/.exec(s)
    if (m) {
      const [owner, name] = repo.split('/')
      return m[2] === name && (!m[1] || m[1] === owner) ? { n: Number(m[3]) } : { foreign: s }
    }
  }
  return { bad: String(x) }
}
// The key keeps its old shape for every step without «nightly», so the steps proven before stay proven (proven.json).
export const stepKey = s => s.label + '|' + JSON.stringify({ pr: s.pr ?? null, is: s.is ?? null, migration: s.migration ?? null, mail: s.mail ?? null, by: s.by ?? null, ...(s.nightly ? { nightly: s.nightly } : {}) })
export const hasCondition = s => !!(s.pr || s.migration || s.mail || s.nightly || s.by === 'yuri' || isWorker(s.by) || s.waits === 'outside')
/** A step that waits outside with no condition of its own: like «by: yuri», a hand «done» proves it. */
export const outsideOnly = s => s?.waits === 'outside' && !s.pr && !s.migration && !s.mail && !s.nightly && !isWorker(s.by)

const hmOf = ms => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' })
/**
 * A worker's step, from the record alone (Yura, 17 Dec 11:32: «почему с вопросительным знаком???»).
 * w: { task, builder: ms|null (a live builder of any session), front: ms|null (a live builder of the front's session, or its folder),
 *      open: [n] (the task's open PRs), seen: {kind: {at, prs?}} (when the daemon first saw that worker on the task), prs: [{n, merged, lastAt}] }.
 * Returns { proof: true } when the worker delivered; { live: {since}|{pr} } while it works; else { why } in the pane's words.
 * Delivered: a builder or the front stopped, and a PR of the task has a commit after it began; a peer: every PR it worked is merged.
 */
export function workerProof(by, w) {
  w = w ?? {}
  const peer = by !== 'builder' && by !== 'front'
  const live = peer ? ((w.open ?? []).length ? { pr: w.open[0] } : null)
    : by === 'front' ? (w.front != null ? { since: w.front } : null)
    : (w.builder ?? w.front) != null ? { since: w.builder ?? w.front } : null
  if (live) return { live }
  // seen is kept per step (its label): a worker seen on one step proves nothing of another.
  const seen = w.seen?.[w.label ?? by]
  const prs = w.prs ?? []
  if (seen && peer && (seen.prs ?? []).length && seen.prs.every(n => prs.find(p => p.n === n)?.merged)) return { proof: true }
  if (seen && !peer && prs.some(p => Number(p.lastAt) > seen.at)) return { proof: true }
  const who = by === 'builder' ? 'сборщик' : by === 'front' ? 'фронт' : by
  if (seen && peer) return { why: 'Никто не работает: у ' + by + ' нет открытого PR с «Task: ' + w.task + '», и его PR не слиты' }
  if (seen) return { why: 'Никто не работает: ' + who + ' начал в ' + hmOf(seen.at) + ' и стоит без нового коммита в PR задачи' }
  if (peer) return { why: 'Никто не работает: ' + by + ' — нет открытого PR с «Task: ' + w.task + '»' }
  return { why: 'Никто не работает: нет ' + (by === 'front' ? 'сборщика фронта' : 'сборщика') + ' с «task: ' + w.task + '»' }
}

// Why a step could not be read, in the words of the pane's error line.
function whyUnread(s, ctx, ref, p) {
  if (ref && ref.foreign) return ref.foreign + ': PR другого репозитория'
  if (ref && !ref.n) return '«' + ref.bad + '»: не номер PR'
  if (s.migration) return 'миграция ' + s.migration
  if (s.mail) return 'письмо от ' + s.mail.from
  if (s.nightly) return 'ночной прогон ' + s.nightly
  if (ref && !p) { const w = ctx.why?.(ref.n); return '#' + ref.n + (w ? ': ' + w : '') }
  return s.label
}

// true: the record proves it. false: the record says not yet. null: the record could not be read (never a guess).
function proofOf(s, ctx, p, ref) {
  if (s.by === 'yuri' || outsideOnly(s)) return s.done === true
  if (ref && !ref.n) return null
  if (s.migration) return ctx.migrations ? ctx.migrations.has(s.migration) : null
  if (s.mail) return ctx.mail ? ctx.mail(s.mail) : null
  if (s.nightly) { if (!NIGHTLY.test(String(s.nightly)) || !ctx.nightly) return null; const c = ctx.nightly(s.nightly); return c == null ? null : c === 'success' }
  if (s.pr) {
    if (!p) return null
    if (s.is === 'live') return !p.merged ? false : ctx.ancestors?.has(p.mergeOid) ? ctx.ancestors.get(p.mergeOid) : null
    if (s.is === 'merged') return p.merged
    if (s.is === 'check') return p.merged || p.check?.conclusion === 'SUCCESS'
    if (s.is === 'review') return p.merged || p.review?.conclusion === 'SUCCESS'
    if (s.is === 'open') return true
    return p.merged || p.live
  }
  return null
}

/**
 * own: the steps of tasks.json. by: Map of PR number to what GitHub says. ctx: { migrations: Set|null, ancestors: Map, mail: fn|null, repo?, why?: n => reason a PR was not read }.
 * sticky: Set of step keys the record proved before. at: the kinds of hands writing now. status: the task's.
 * workers: what workerProof reads (a worker's step). judged: the task works now (running, not on Hold); default true.
 * Returns { steps, proved }: proved are the keys newly proved, for the caller to keep.
 */
export function proveSteps({ own, by, ctx, sticky, at, status, workers, judged = true }) {
  const proved = []
  const steps = own.map(s => {
    const ref = s.pr ? prRef(s.pr, ctx.repo ?? '') : null
    const p = ref?.n ? by.get(ref.n) ?? null : null
    const key = stepKey(s)
    const worker = !s.pr && isWorker(s.by) ? workerProof(s.by, { task: '', open: [], seen: {}, prs: [], ...(workers ?? {}), label: s.label }) : null
    const proof = worker ? (worker.proof === true) : proofOf(s, ctx, p, ref)
    // A worker's proof is read anew each time and never kept in proven.json: its key names no task, and two tasks may have a step «Сборка».
    const byRecord = proof === true && s.by !== 'yuri' && !outsideOnly(s) && !worker
    if (byRecord && !sticky.has(key)) proved.push(key)
    // Done is what the record proves (or Yuri's own step, done by hand). A hand «done» of anyone else is a claim: it counts for nothing, and the step says so (hand).
    // A task that does not work now (on Hold, blocked, new) is not judged: its finished steps are history, not news (defect 7, 17 Dec).
    const done = proof === true || (!worker && sticky.has(key)) || (s.done === true && (s.by === 'yuri' || outsideOnly(s) || !judged))
    const hand = !done && s.done === true
    // A merged PR whose deploy is not compared yet waits for the next slow read: that is a wait, not a failed read.
    const pending = !done && proof === null && !!p && s.is === 'live' && p.merged
    const unread = !done && proof === null && hasCondition(s) && !pending
    // A PR of another repo, or a word, is a line aside: never done, never the step in hand, never holding the task open.
    const aside = !!ref && !ref.n
    const base = { done, runs: false, red: false, waits: false, unproven: !hasCondition(s) && !done, hand, unread, by: s.pr ? null : (s.by ?? null), ...(unread ? { why: whyUnread(s, ctx, ref, p) } : {}), ...(aside ? { aside: true } : {}), ...(s.waits === 'outside' ? { outside: true } : {}), ...(worker && !done ? { worker: worker.live ? { live: worker.live } : { why: worker.why } } : {}) }
    // The nightly run that failed is red; one not run yet waits.
    if (s.nightly && !done && proof === false && ctx.nightly) { const c = ctx.nightly(s.nightly); if (c && c !== 'success' && c !== 'none' && c !== 'in_progress' && c !== 'queued') return { label: s.label + ': ночной прогон красный (' + c + ')', ...base, red: true } }
    if (worker && !done) return { label: s.label + (hand ? ': отмечен рукой, без доказательства' : ''), ...base, runs: !!worker.live, waits: !worker.live }
    // A step that could not be read says so; one of another repo or with no number says that instead; a hand «done» with no proof says so (it is not counted as done).
    const said = unread ? (ref?.foreign ? ': PR другого репозитория, окно его не читает' : ref && !ref.n ? ': не номер PR' : ': не прочитано') : pending ? ': выкладка ещё не сверена' : hand && !hasCondition(s) ? ': отмечен рукой, без доказательства' : ''
    if (!p || done) return { label: s.label + said, ...base, runs: !done && !s.pr && s.by === 'front' && at.has('фронт') }
    const act = !p.draft && ((s.is === 'check' && p.check?.status === 'IN_PROGRESS') || (s.is === 'review' && p.review?.status === 'IN_PROGRESS') || (s.is === 'live' && (p.merged || p.check?.status === 'IN_PROGRESS' || p.review?.status === 'IN_PROGRESS')))
    const failed = !p.draft && (((s.is === 'check' || s.is === 'live') && p.check?.conclusion === 'FAILURE') || ((s.is === 'review' || s.is === 'live') && p.review?.conclusion === 'FAILURE'))
    return { label: s.label + (failed ? (at.has('сборщик') ? ': красные, чинится' : ': красные') : '') + said, ...base, runs: act || (failed && at.has('сборщик')), red: failed }
  })
  // A builder's own step: the first undone one runs while a builder writes (a folder of the task's trees, seen by its processes).
  if (at.has('сборщик') && !steps.some(s => s.red)) { const b = steps.find(s => s.by === 'builder' && !s.done && !s.aside); if (b) { b.runs = true; b.waits = false } }
  // A running task: its first step that is not done is the one in hand, unless it is red or waits for the owner.
  if (status === 'running') {
    const first = steps.find(s => !s.done && !s.aside)
    if (first && !first.red) { if (first.by === 'yuri' || first.outside || (first.worker && first.waits)) { first.waits = true; first.runs = false } else first.runs = true }
  }
  return { steps, proved }
}

// ---- The readers. Each answers null when it could not read, never a guess. ----

/** One read for all migrations: the command of config.sqlRead gets the SQL as its last argument and prints rows (psql -A). */
export async function readMigrations(run, sqlRead, versions) {
  if (!versions.length) return new Set()
  if (!sqlRead || versions.some(v => !MIGRATION.test(v))) return null
  const [cmd, ...args] = sqlRead.split(/\s+/)
  const sql = "select version from supabase_migrations.schema_migrations where version in ('" + versions.join("','") + "')"
  const out = await run(cmd, [...args, sql])
  // Only psql's own answer is read: its «(N rows)» line closes it. Anything else (an error that names a «version») is unread, never «not applied».
  if (out == null || !/^\([0-9]+ rows?\)\s*$/m.test(out)) return null
  return new Set(out.split('\n').map(l => l.trim()).filter(l => MIGRATION.test(l)))
}

/**
 * The PRs of this repo in ONE GraphQL read (ns: numbers that passed prRef). GitHub may answer in part: { data, errors }
 * with a null for a PR it does not know, and gh then exits 1 with that body on stdout. Returns { got: {n: pr}, miss: {n: why},
 * error }: what was read is kept, what was not is named with its reason; error is set when GitHub refused the whole read.
 */
export async function readPrs(run, repo, ns, fields) {
  const out = { got: {}, miss: {}, error: '' }
  if (!ns.length) return out
  const [owner, name] = repo.split('/')
  const text = await run('gh', ['api', 'graphql', '-f', 'query=query{repository(owner:"' + owner + '",name:"' + name + '"){' + ns.map(n => 'p' + n + ':pullRequest(number:' + n + '){' + fields + '}').join(' ') + '}}'])
  let j = null
  try { j = JSON.parse(text) } catch {}
  const errors = Array.isArray(j?.errors) ? j.errors : []
  const data = j?.data?.repository
  if (!data) out.error = text == null ? 'GitHub не ответил' : String(errors[0]?.message ?? errors[0]?.type ?? 'ответ GitHub не прочитан')
  for (const n of ns) {
    if (data?.['p' + n]) { out.got[n] = data['p' + n]; continue }
    const e = errors.find(x => Array.isArray(x.path) && x.path.includes('p' + n))
    out.miss[n] = out.error || (e ? (e.type === 'NOT_FOUND' ? 'нет такого PR' : String(e.message ?? e.type)) : 'GitHub не дал ответа')
  }
  return out
}

/**
 * The PRs in reads of at most `size` each (GitHub refuses one query whose cost is too high: 156 PRs were refused, 45 passed), and
 * a merged PR read once is kept in `kept` (its facts never change) and never asked again. Same answer as readPrs, plus
 * changed: true when `kept` got a new PR for the caller to save.
 */
export async function readPrsKept(run, repo, ns, fields, kept, size = 20, budgetMs = 12000, now = () => Date.now()) {
  const out = { got: {}, miss: {}, error: '', changed: false }
  const until = now() + budgetMs // the pane waits 25 s for the whole run: no new read starts after this
  const ask = ns.filter(n => !kept[n])
  for (const n of ns) if (kept[n]) out.got[n] = kept[n]
  const parts = []
  for (let i = 0; i < ask.length; i += size) parts.push(ask.slice(i, i + size))
  // One read after another: once GitHub refuses a whole read (its hourly budget is spent), the rest is not asked and carries the same reason.
  for (const part of parts) {
    if (out.error) { for (const n of part) out.miss[n] = out.error; continue }
    if (now() > until) { for (const n of part) out.miss[n] = 'не успели прочитать, прочтём в следующий раз'; continue }
    const r = await readPrs(run, repo, part, fields)
    Object.assign(out.got, r.got); Object.assign(out.miss, r.miss)
    out.error = r.error
  }
  for (const n of ask) if (out.got[n]?.state === 'MERGED') { kept[n] = out.got[n]; out.changed = true }
  return out
}

/** The commit production serves, from GET /api/version. */
export async function readVersion(fetcher, url) {
  try { const j = await (await fetcher(url, { signal: AbortSignal.timeout(8000) })).json(); return typeof j?.commit === 'string' && j.commit ? j.commit : null } catch { return null }
}

/** Is the merge commit an ancestor of (or the same as) the deployed commit? GitHub's compare: the deployed commit is «ahead» of it or «identical». */
export async function readAncestor(run, repo, mergeOid, deployed) {
  const out = await run('gh', ['api', 'repos/' + repo + '/compare/' + mergeOid + '...' + deployed, '--jq', '.status'])
  const s = out?.trim()
  return s === 'ahead' || s === 'identical' ? true : s === 'behind' || s === 'diverged' ? false : null
}

/** A mail from a sender after a time: a file in mailDir/<to>/{new,done} whose name or first lines name the sender, newer than `since`. */
export function readMail(fs, mailDir, defaultTo) {
  return m => {
    if (!mailDir || !m?.from) return null
    const since = Date.parse(m.since ?? '')
    const from = String(m.from).toLowerCase()
    try {
      for (const box of ['new', 'done']) {
        const dir = mailDir + '/' + (m.to ?? defaultTo) + '/' + box
        if (!fs.exists(dir)) continue
        for (const f of fs.list(dir)) {
          if (!(since <= fs.mtime(dir + '/' + f))) continue
          if (f.toLowerCase().includes(from) || fs.head(dir + '/' + f).toLowerCase().includes(from)) return true
        }
      }
      return false
    } catch { return null }
  }
}

/** A read kept for 60 s in `cache` (a plain object the caller saves): failures too, so a down database is asked once a minute. */
export async function cached(cache, key, now, read, ttl = 60000) {
  const hit = cache[key]
  if (hit && now - hit.at < ttl) return hit.v
  const v = await read()
  cache[key] = { at: now, v }
  return v
}

/** The runs of the nightly workflow (gh run list --json createdAt,status,conclusion,event) by their date in the zone:
 *  {date: conclusion} for a finished run, {date: status} for one that runs. The scheduled run of a date stands (a run by hand
 *  that day, cancelled or not, does not hide the night's result); else the newest. */
export function nightlyByDate(runs, timeZone = 'Europe/London') {
  const out = {}
  const rank = r => (r.event === 'schedule' ? '1' : '0') + String(r.createdAt)
  for (const r of [...(runs ?? [])].sort((a, b) => rank(b).localeCompare(rank(a)))) {
    const ms = Date.parse(r.createdAt); if (!Number.isFinite(ms)) continue
    const d = new Date(ms).toLocaleDateString('en-CA', { timeZone })
    if (d in out) continue
    out[d] = r.status === 'completed' ? (r.conclusion ?? 'none') : String(r.status ?? 'none').toLowerCase()
  }
  return out
}
