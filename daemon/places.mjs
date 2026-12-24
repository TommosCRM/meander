// At most three tasks are in work (Yura, 24 Dec 2026, 16:38 London: «ну останови субагентов сейчас и сделай так как ты говоришь», on
// the proposal: two or three tasks from the top of his order, one owner each, the next one starts when the result of one is on his
// screen; 17:01: «ну и как ты планируеш держать работу по новой системе? ты же забудешь об этом»). The lead's memory held no such
// rule, so this file does. The hook of builders (check/a-builder-works-only-the-top-tasks.py) asks it after the rule of the turn.
//
// places.json in the plan's folder is a list. A place: {task, who, at, waits?, pushedBy?, freed?}. It is held until it is freed by
//   - a proof: who looked, where, what was seen and the file or the link that shows it; never by the one who built it; or
//   - Yura's own typed words that stop the task (their id in his record).
// A task that waits holds no place only while its question to him is open in questions.json, or until the day named with a person.
// A critical defect of production pushes the lowest task out; that one holds its place again when the critical one is freed.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { changeQuestions as change, londonHour, readQuestions as readList } from './questions.mjs'

export const PLACES = 3
export const SAW_MIN = 20
const text = v => (typeof v === 'string' ? v.trim() : '')
const open = p => !p.freed

/** Whether this place counts among the three now. */
export function holds(p, all, questions, now) {
  if (!open(p)) return false
  if (p.pushedBy && all.some(x => open(x) && x.task === p.pushedBy)) return false
  if (p.waits?.question) return questions.find(q => q.id === p.waits.question)?.state !== 'open'
  if (p.waits?.until) return now >= Date.parse(p.waits.until)
  return true
}
const said = (p, i) => (i + 1) + ') «' + p.task + '», ' + p.who + ', since ' + londonHour(p.at)

/** Gives the task a place, or says why not. The list is changed in place. */
export function take(all, { task, who, critical = '', order = [], questions = [], now = Date.now() }) {
  if (!text(task)) return { ok: false, why: 'no task is named' }
  const mine = all.find(p => open(p) && p.task === task)
  if (mine && holds(mine, all, questions, now)) return { ok: true }
  if (!mine && !text(who)) return { ok: false, why: 'a place names its one owner (--who)' }
  const held = all.filter(p => holds(p, all, questions, now))
  if (held.length >= PLACES) {
    if (!text(critical)) return { ok: false, why: PLACES + ' tasks are in work, and that is the limit (Yura, 24 Dec 2026, 16:38). ' + held.map(said).join('; ') +
      '. «' + task + '» starts when one of them is proved on his screen: bin/meander-place --free <task> --by <who looked> --where <place> --saw <what> --shown <file or link>.' }
    const place = p => { const i = order.indexOf(p.task); return i < 0 ? Infinity : i }
    held.sort((a, b) => place(b) - place(a))[0].pushedBy = task
  }
  if (mine) { delete mine.waits; delete mine.pushedBy } else all.push({ task, who: text(who), at: new Date(now).toISOString(), ...(text(critical) ? { critical: text(critical) } : {}) })
  return { ok: true }
}

/** Frees the place by a proof. */
export function free(all, { task, by, where, saw, shown, now = Date.now(), exists = existsSync }) {
  const p = all.find(x => open(x) && x.task === task)
  if (!p) return { ok: false, why: '«' + task + '» has no place' }
  if (!text(by) || !text(where) || text(saw).length < SAW_MIN) return { ok: false, why: 'a proof says who looked (--by), where (--where) and what was seen (--saw, ' + SAW_MIN + ' characters or more)' }
  if (text(by).toLowerCase() === p.who.toLowerCase()) return { ok: false, why: '«' + p.who + '» built it: another one looks at the result' }
  if (!/^https:\/\/\S+$/.test(text(shown)) && !(text(shown).startsWith('/') && exists(text(shown)))) return { ok: false, why: '--shown names the picture, the film or the log: a file that exists, or a link' }
  p.freed = { at: new Date(now).toISOString(), by: text(by), where: text(where), saw: text(saw), shown: text(shown) }
  return { ok: true }
}

/** Frees the place by Yura's own words: the line of his record with this id, typed by him and not by a machine. */
export function stopped(all, { task, words, lines, now = Date.now() }) {
  const p = all.find(x => open(x) && x.task === task)
  if (!p) return { ok: false, why: '«' + task + '» has no place' }
  const his = lines.find(l => l.id === words && l.kind === 'typed' && l.machine === false)
  if (!his) return { ok: false, why: 'no words of Yura have the id ' + words }
  p.freed = { at: new Date(now).toISOString(), words, said: String(his.text).slice(0, 300) }
  return { ok: true }
}

/** The task waits: for an open question to Yura about this task, or for a named person until a day at most a week away. */
export function waits(all, { task, question, person, until, questions = [], now = Date.now() }) {
  const p = all.find(x => open(x) && x.task === task)
  if (!p) return { ok: false, why: '«' + task + '» has no place' }
  if (question) {
    const q = questions.find(x => x.id === question)
    if (q?.state !== 'open' || q.task !== task) return { ok: false, why: 'the question ' + question + ' is not an open question about «' + task + '» in Meander' }
    p.waits = { question }
    return { ok: true }
  }
  const at = Date.parse(until ?? '')
  if (!text(person) || !(at > now) || at - now > 7 * 86_400_000) return { ok: false, why: 'a wait names an open question (--question), or a person and a day within a week (--person, --until)' }
  p.waits = { person: text(person), until: new Date(at).toISOString() }
  return { ok: true }
}

export const placesFile = dir => process.env.MEANDER_PLACES || join(dir, 'places.json')
export const readPlaces = dir => readList(placesFile(dir))
export const questionsOf = dir => readList(join(dir, 'questions.json'))
export const changePlaces = (dir, f) => change(placesFile(dir), f)
export const orderOf = dir => JSON.parse(readFileSync(join(dir, 'yuri.json'), 'utf8')).approved ?? []
