// An ask (a step of Yuri's, in tasks.json «asks») closes by itself from the record (Yura, 15 Dec: «the last hand the lead keeps in the pane»).
// An ask is a string, or {text, proof?, doneAt?}. proof is one of {sql}, {http, expect?}, {pr, is: 'merged'|'live'}.
// When the proof holds, the daemon sets doneAt (kept in the file); a done ask is not shown as waiting. An ask with no proof stays as it was.
// Pure but for checkProof, which takes its readers as arguments, so tests give fakes.

export const ASK_EVERY_MS = 60000

export const askText = a => typeof a === 'string' ? a : typeof a?.text === 'string' ? a.text : typeof a?.ask === 'string' ? a.ask : ''
export const askDone = a => !!(a && typeof a === 'object' && a.doneAt)
/** The asks still waiting for him. */
export const openAsks = asks => (Array.isArray(asks) ? asks : []).filter(a => askText(a).trim() && !askDone(a))
// Yura, 23 Dec 2026, 17:32: his press at a task whose only ask began «Тойто: …» ordered the lead to open a question that did not exist.
// An ask that begins with the name of another waits for that one; every other ask is his. Toyto is Тойто in Latin letters.
const ANOTHER = /^(?:Тойто|Toyto|Фронт|Wintermute|ревьюер|лид|сборщик)(?![\p{L}\p{N}])/iu
export const isHisAsk = a => !ANOTHER.test(askText(a).trim())
// Yura, 9 Dec 2026, 19:55: a task that waits for him in a line «Ждёт: Юра …» of its «left» carries the button too.
const HIS_WAIT = /^Ждёт:\s*(?:Юр(?:а|ы|е|у|ой|ий|ия|ию|ием|ии)|Yura|Yuri)(?![\p{L}\p{N}])/iu
/** What a line of «left» waits for from him: the words after his name (the whole line when there are none), or '' when it is no wait of his. */
export const hisWaitOf = line => { const s = String(line).trim(); return !HIS_WAIT.test(s) ? '' : s.replace(HIS_WAIT, '').replace(/^[\s,:—–-]+/, '').replace(/^\((.*)\)$/, '$1').trim() || s }
/** Whom another's ask waits for, in words: «Тойто: две правки» is «Ждёт: Тойто — две правки». */
export const whomAnAskWaitsFor = a => 'Ждёт: ' + askText(a).trim().replace(/^([^\s:]+(?: \([^)]*\))?):\s*/, '$1 — ')
export const askProof = a => (a && typeof a === 'object' && a.proof && typeof a.proof === 'object') ? a.proof : null
/** The key of an ask in the throttle file. */
export const askKey = (t, a) => t.id + '|' + askText(a)

/** «ask with no proof: <task>» for each running or new task with an open ask that carries no proof (one line per task). */
export function asksWithNoProof(tasks) {
  return tasks.filter(t => t.status !== 'done' && openAsks(t.asks).some(a => !askProof(a))).map(t => 'ask with no proof: ' + t.id)
}

// A read-only select: one statement, starts with select or with, no word that writes.
const WRITES = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|call|do|vacuum|reindex|comment|lock|set|reset|refresh|merge|execute|listen|notify|into)\b|pg_sleep|lo_(import|export)|pg_(read|write)_|dblink|;\s*\S/i
export const readOnlySql = s => typeof s === 'string' && /^\s*(select|with)\b/i.test(s) && !WRITES.test(s.replace(/'(?:[^']|'')*'/g, "''"))

/** Rows of a psql -A answer: the «(N rows)» line. null when it is no answer. */
export function rowsOf(out) {
  if (out == null) return null
  const m = String(out).match(/\((\d+) rows?\)\s*$/)
  return m ? Number(m[1]) : null
}

/** proof: the ask's proof. rd: {sql(text) -> output|null, http(url) -> status|null, pr(n) -> {merged, live}|null}.
 *  true: it holds. false: it does not (yet). null: it could not be read (never a guess). */
export async function checkProof(proof, rd) {
  try {
    if (typeof proof?.sql === 'string') {
      if (!readOnlySql(proof.sql)) return null
      const n = rowsOf(await rd.sql(proof.sql))
      return n == null ? null : n > 0
    }
    if (typeof proof?.http === 'string') {
      const s = await rd.http(proof.http)
      return s == null ? null : s === (proof.expect ?? 200)
    }
    if (Number.isInteger(proof?.pr) && (proof.is === 'merged' || proof.is === 'live')) {
      const p = await rd.pr(proof.pr)
      return p == null ? null : proof.is === 'merged' ? !!p.merged : !!p.live
    }
  } catch {}
  return null
}

/** The text of tasks.json with the asks named in done ({id, text}) marked done at `at`; a string ask becomes {text, doneAt}. The rest as it was. */
export function markAsksDone(text, done, at) {
  if (!done.length) return text
  const all = JSON.parse(text)
  let changed = false
  for (const t of all) {
    if (!Array.isArray(t.asks)) continue
    t.asks = t.asks.map(a => {
      if (askDone(a) || !done.some(d => d.id === t.id && d.text === askText(a))) return a
      changed = true
      return { ...(typeof a === 'string' ? { text: a } : a), doneAt: at }
    })
  }
  return changed ? JSON.stringify(all, null, 1) : text
}

/** One pass: the open asks with a proof that are due (not read in the last ASK_EVERY_MS; seen: {key: ms}). Returns {done: [{id,text}], seen}. */
export async function closeAsks(tasks, seen, now, rd) {
  const next = { ...seen }, done = []
  for (const t of tasks) {
    if (t.status === 'done') continue
    for (const a of openAsks(t.asks)) {
      const proof = askProof(a); if (!proof) continue
      const k = askKey(t, a)
      if (k in next && now - next[k] < ASK_EVERY_MS) continue
      next[k] = now
      if (await checkProof(proof, rd) === true) done.push({ id: t.id, text: askText(a) })
    }
  }
  return { done, seen: next }
}
