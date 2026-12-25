// The lead's questions on the owner's phone (Yura, 23 Dec 2026, 14:33 London: «допили меандр, чтобы я там мог отвечать на твои
// вопросы в стиле askuserquestion»). One file, questions.json in the plan's folder: bin/meander-ask writes a question, the app
// writes its answer. This module is the one place for the agreed format, the write of the file and the signature of an answer.
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes, sign, verify } from 'node:crypto'

export const OWN_ANSWER = 'Свой ответ'
export const WORDS_MAX = 2000
export const REPLY_MAX = 4000
export const REPLY_BY_MAX = 60
const MAX = { header: 60, question: 400, fact: 300, before: 600, was: 4000, now: 4000, label: 80, description: 300 }
const FIELDS = ['task', 'header', 'question', 'situation', 'before', 'was', 'now', 'options']

const text = v => (typeof v === 'string' ? v.trim() : '')
const has = v => v !== undefined && v !== null
const cyrillic = s => /[а-яё]/i.test(s)
/** The id of a clause of the requirements: LEGAL-03.2, SCR-23.1, WAKE-06. */
const CLAUSE = /\b[A-Z]{2,}-\d{2}(?:\.\d+)?\b/

/** The reason a question breaks the agreed format, or null. The rules are those of a-question-goes-through-the-window.py. */
export function whyNot(q) {
  if (!q || typeof q !== 'object' || Array.isArray(q) || 'questions' in q) return 'один вопрос за раз: на входе один объект, не список'
  const odd = Object.keys(q).find(k => !FIELDS.includes(k))
  if (odd) return 'нет такого поля: ' + odd + ' (есть: ' + FIELDS.join(', ') + ')'
  for (const k of ['task', 'header', 'question']) if (!text(q[k])) return 'нет поля ' + k
  const bare = q.question.replace(/«[^»]*»/g, '')
  if ((bare.match(/\?/g) ?? []).length !== 1 || !/\?\s*$/.test(bare)) return 'один вопрос: в question один знак вопроса, в конце'
  const facts = Array.isArray(q.situation) ? q.situation : []
  if (facts.length < 2 || facts.length > 3 || facts.some(f => !text(f))) return 'нет ситуации: что случилось и где, в двух-трёх коротких фактах (situation)'
  const options = Array.isArray(q.options) ? q.options : []
  if (options.length < 2 || options.length > 4) return 'ответов от двух до четырёх (options)'
  if (options.some(o => !text(o?.label) || !text(o?.description))) return 'у каждого ответа есть label и description: что он меняет'
  if (!/\(рекомендую\)$/i.test(text(options[0].label))) return 'первый ответ не кончается на «(рекомендую)»'
  if (options.slice(1).some(o => /рекомендую/i.test(o.label))) return '«(рекомендую)» стоит только у первого ответа'
  if (new Set(options.map(o => text(o.label))).size !== options.length || options.some(o => text(o.label) === OWN_ANSWER)) return 'ответы называются по-разному, и ни один не «' + OWN_ANSWER + '»'
  for (const k of ['before', 'was', 'now']) if (has(q[k]) && !text(q[k])) return 'поле ' + k + ' пустое'
  if (has(q.was) !== has(q.now)) return 'требование целиком: was и now вместе или ни одного'
  if ([q.question, ...facts, ...options.map(o => o.description)].some(s => !cyrillic(s))) return 'вопрос, ситуация и ответы пишутся по-русски'
  if (!has(q.before) && CLAUSE.test(JSON.stringify([q.header, q.question, facts, q.was, q.now, options]))) return 'назван пункт требований: добавьте before, «Ты решал раньше: …» (scripts/history <ID>)'
  const sizes = [...['header', 'question', 'before', 'was', 'now'].map(k => [k, q[k]]), ...facts.map(f => ['fact', f]), ...options.flatMap(o => [['label', o.label], ['description', o.description]])]
  const long = sizes.find(([k, v]) => has(v) && String(v).length > MAX[k])
  return long ? 'слишком длинно: ' + long[0] + ' не больше ' + MAX[long[0]] + ' знаков' : null
}

// A question of the window at the desk (AskUserQuestion) that stands on the phone too, whole and in its own words. The window's own
// hooks judged its format before it opened; here is only what the phone can show.
const DESK_MAX = { header: 60, question: 8000, label: 200, description: 1000 }
/** The reason a question of the window cannot stand on the phone, or null. */
export function whyNotFromTheDesk(q) {
  if (!q || typeof q !== 'object' || Array.isArray(q)) return 'на входе один вопрос окна'
  if (!text(q.task) || !text(q.question)) return 'нет задачи или вопроса'
  if (q.multiSelect || (has(q.kind) && q.kind !== 'choice')) return 'телефон показывает только выбор одного ответа'
  const options = Array.isArray(q.options) ? q.options : [], labels = options.map(o => text(o?.label))
  if (options.length < 2 || options.length > 4 || labels.some(l => !l || l === OWN_ANSWER) || new Set(labels).size !== labels.length) return 'ответов от двух до четырёх, с разными названиями'
  if (options.some(o => has(o.preview))) return 'у ответа есть образец, телефон его не показывает'
  const long = [['header', q.header], ['question', q.question], ...options.flatMap(o => [['label', o.label], ['description', o.description]])].find(([k, v]) => String(v ?? '').length > DESK_MAX[k])
  return long ? 'слишком длинно: ' + long[0] : null
}
/** The window's question in the file: its texts letter for letter, because the answer goes back to the window's call. */
export const aDeskQuestion = (q, now) => ({
  id: 'q-' + randomBytes(4).toString('hex'), at: new Date(now).toISOString(), task: text(q.task), header: text(q.header), question: q.question, situation: [],
  options: q.options.map(o => ({ label: o.label, description: String(o.description ?? '') })), desk: true, state: 'open',
})
/** The one line that names a question: of a window's long text, its last line that asks. */
export const theLineOf = q => (q.desk ? q.question.split('\n').map(text).filter(l => l.endsWith('?')).at(-1) || q.header || text(q.question).slice(0, 200) : q.question)

/** Whether an entry of the file is a question the app may draw: another program could write anything there. */
export const isAQuestion = q => /^q-[0-9a-f]{8}$/.test(q?.id ?? '') && !(q.desk ? whyNotFromTheDesk(q) : whyNot(Object.fromEntries(FIELDS.filter(k => has(q[k])).map(k => [k, q[k]]))))

/** The question as it stands in the file: only the fields of the format, and its id. */
export function aQuestion(q, now) {
  return {
    id: 'q-' + randomBytes(4).toString('hex'), at: new Date(now).toISOString(), task: text(q.task), header: text(q.header), question: text(q.question), situation: q.situation.map(text),
    ...(has(q.before) ? { before: text(q.before) } : {}), ...(has(q.was) ? { was: text(q.was), now: text(q.now) } : {}),
    options: q.options.map(o => ({ label: text(o.label), description: text(o.description) })), state: 'open',
  }
}

/** Every question of the file; no file is no question, a file that cannot be read throws. */
export function readQuestions(file) {
  let raw
  try { raw = readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const all = JSON.parse(raw)
  if (!Array.isArray(all)) throw new Error('questions.json не список')
  return all
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
/** One change of the file under a lock: two programs write it (the command and the app). f changes the list in place; its answer is returned. */
export function changeQuestions(file, f) {
  const lock = file + '.lock'
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      // A writer that died holds it: a change takes milliseconds.
      try { if (Date.now() - statSync(lock).mtimeMs > 10_000) { rmSync(lock, { recursive: true, force: true }); continue } } catch {}
      if (i >= 100) throw new Error('questions.json занят другим писателем')
      pause(20)
    }
  }
  try {
    const all = readQuestions(file), before = JSON.stringify(all)
    const out = f(all)
    if (JSON.stringify(all) !== before) {
      const tmp = file + '.' + process.pid + '.tmp'
      writeFileSync(tmp, JSON.stringify(all, null, 1), { mode: 0o600 })
      renameSync(tmp, file)
    }
    return out
  } finally { rmSync(lock, { recursive: true, force: true }) }
}

// The signature covers what he read, what he answered and the project whose plan asked: none can be changed after it. The project
// stands last and only when the record has it, so an answer signed before the field (23 Dec 2026) stays true.
const said = q => Buffer.from(JSON.stringify([q.id, q.task, q.header, q.question, q.situation, q.before ?? null, q.was ?? null, q.now ?? null, q.options, q.answer ?? null, q.words ?? null, q.answeredAt ?? null, ...(has(q.project) ? [q.project] : [])]))
/** The app's signature of an answer (Ed25519, its private key in app/secrets). */
export const signed = (q, privateKey) => sign(null, said(q), privateKey).toString('base64')
/** Whether the app wrote this answer. An answer with no true signature is no answer. */
export function isHis(q, publicKey) {
  try { return q.state === 'answered' && typeof q.sig === 'string' && verify(null, said(q), publicKey, Buffer.from(q.sig, 'base64')) } catch { return false }
}

export const londonHour = at => new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' })

/** Whether the owner's free-text answer asks a question back in the same channel. */
export const asksBack = q => typeof q?.words === 'string' && q.words.includes('?')

/** Validation reason for a reply posted back into a question thread, or null. */
export function whyNotReply(text) {
  if (typeof text !== 'string' || !text.trim()) return 'пустой ответ'
  if (text.length > REPLY_MAX) return 'слишком длинно: не больше ' + REPLY_MAX + ' знаков'
  return null
}

/** Validated reply entries stored on a question (not covered by the owner's Ed25519 signature). */
export const repliesOf = q =>
  Array.isArray(q?.replies)
    ? q.replies
        .filter(r => typeof r?.text === 'string' && r.text.trim() && typeof r?.at === 'string' && Number.isFinite(Date.parse(r.at)))
        .map(r => ({ text: r.text, at: r.at, ...(typeof r.by === 'string' && r.by.trim() ? { by: r.by.trim().slice(0, REPLY_BY_MAX) } : {}) }))
    : []
