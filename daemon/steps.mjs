// A step is done because the record says so, never because the lead remembered: the proof of each kind of step.
// Pure but for the readers at the bottom, which take their tools (a shell, a fetch, a clock) as arguments, so tests give fakes.
//
// The conditions a step of tasks.json may carry (one per step):
//   {pr:N, is:'check'|'review'|'open'|'merged'|'live'}  GitHub: the check or the review passed, the PR merged, or merged AND on the commit production serves
//   {migration:'YYYYMMDDHHMMSS'}                         a row in supabase_migrations.schema_migrations
//   {mail:{from:'wintermute', since:'ISO', to?:'lead'}}  a file from that sender, newer than `since`, in mailDir/<to>/{new,done}
//   {by:'yuri'}                                          what only he can do: done only when `done: true` is set by hand
// A step with none of them and no `done` is «unproven»: the lead's memory is all it has.

export const MIGRATION = /^[0-9]{14}$/
export const stepKey = s => s.label + '|' + JSON.stringify({ pr: s.pr ?? null, is: s.is ?? null, migration: s.migration ?? null, mail: s.mail ?? null, by: s.by ?? null })
const hasCondition = s => !!(s.pr || s.migration || s.mail || s.by === 'yuri')

// true: the record proves it. false: the record says not yet. null: the record could not be read (never a guess).
function proofOf(s, ctx, p) {
  if (s.by === 'yuri') return s.done === true
  if (s.migration) return ctx.migrations ? ctx.migrations.has(s.migration) : null
  if (s.mail) return ctx.mail ? ctx.mail(s.mail) : null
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
 * own: the steps of tasks.json. by: Map of PR number to what GitHub says. ctx: { migrations: Set|null, ancestors: Map, mail: fn|null }.
 * sticky: Set of step keys the record proved before. at: the kinds of hands writing now. status: the task's.
 * Returns { steps, proved }: proved are the keys newly proved, for the caller to keep.
 */
export function proveSteps({ own, by, ctx, sticky, at, status }) {
  const proved = []
  const steps = own.map(s => {
    const p = s.pr ? by.get(s.pr) : null
    const key = stepKey(s)
    const proof = proofOf(s, ctx, p)
    const byRecord = proof === true && s.by !== 'yuri'
    if (byRecord && !sticky.has(key)) proved.push(key)
    // Done is what the record proves (or Yuri's own step, done by hand). A hand «done» of anyone else is a claim: it counts for nothing, and the step says so (hand).
    const done = proof === true || sticky.has(key) || (s.done === true && s.by === 'yuri')
    const hand = !done && s.done === true
    const unread = !done && proof === null && hasCondition(s)
    const base = { done, runs: false, red: false, waits: false, unproven: !hasCondition(s) && !done, hand, unread, by: s.pr ? null : (s.by ?? null) }
    if (!p || done) return { label: s.label + (unread ? ': не прочитано' : ''), ...base, runs: !done && !s.pr && s.by === 'front' && at.has('фронт') }
    const act = !p.draft && ((s.is === 'check' && p.check?.status === 'IN_PROGRESS') || (s.is === 'review' && p.review?.status === 'IN_PROGRESS') || (s.is === 'live' && (p.merged || p.check?.status === 'IN_PROGRESS' || p.review?.status === 'IN_PROGRESS')))
    const failed = !p.draft && (((s.is === 'check' || s.is === 'live') && p.check?.conclusion === 'FAILURE') || ((s.is === 'review' || s.is === 'live') && p.review?.conclusion === 'FAILURE'))
    return { label: s.label + (failed ? (at.has('сборщик') ? ': красные, чинится' : ': красные') : '') + (unread ? ': не прочитано' : ''), ...base, runs: act || (failed && at.has('сборщик')), red: failed }
  })
  // A builder's own step: the first undone one runs while a builder writes.
  if (at.has('сборщик') && !steps.some(s => s.red)) { const b = steps.find(s => s.by === 'builder' && !s.done); if (b) b.runs = true }
  // A running task: its first step that is not done is the one in hand, unless it is red or waits for the owner.
  if (status === 'running') {
    const first = steps.find(s => !s.done)
    if (first && !first.red) { if (first.by === 'yuri') { first.waits = true; first.runs = false } else first.runs = true }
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
  if (out == null || !/version|[0-9]{14}|\(0 rows\)/.test(out)) return null
  return new Set(out.split('\n').map(l => l.trim()).filter(l => MIGRATION.test(l)))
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
