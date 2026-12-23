// The turn of Yura's order: ONE rule, read by the hook of Agent (check/a-builder-works-only-the-top-tasks.py, through the
// command at the bottom), by the CPU guard (daemon/the-cores.mjs, by import) and by the plan check. Copy this file and busy.mjs
// beside the-cores.mjs wherever that one runs.
//
// Yura, 16 Dec 2026 13:25: all free cores go to task one while more cores make it faster; only the cores it cannot use go to
// task two, and so on. 18:08: the lead «не должен мочь» start a builder past the order. 18:24: «ты должен форсировать
// распараллеливание задач вверху. Первые две (даже одна) - это правильный выбор если параллеливание работает и дает прирост.
// А если нет, то ниже.» No fixed limit of two. 17 Dec: «busy» is counted from the record, never written by the lead.
//
// - The order: yuri.json «approved», minus «paused» (Hold), minus done (and minus an id tasks.json does not have).
// - A task passes the turn on when it waits for Yura (status «blocked», or its first open step is «by: yuri»), when the record
//   holds it busy (busy.mjs: a live builder, a PR in check, a deploy in progress, an armed merge job, a nightly date or a mail
//   not come, a peer named by «full» whose mail from the lead has no answer). A hand mark alone passes nothing on.
//   One live builder alone passes nothing on either (17 Dec 23:05): two builders or more do (the task is being split).
// - The turn: the order up to and including the first task that does not pass the turn on.
// - A builder starts only for a task in the turn; for any task but that first one, only while the governor reads no pressure (busy3 under
//   80%, PSI, the RAM floor). The 1-minute load is read only when the governor gives no numbers: under 70% of the cores.
import { busySaid, busyFileOf, readBusyRecord } from './busy.mjs'
export const FULL_FOR_MS = 30 * 60 * 1000
export const FULL_WHY_MIN = 20
export const LOAD_SHARE = 0.7

export const waitsForYura = (t) => {
  if (t.status === 'blocked') return true
  const open = (t.steps ?? []).find((s) => !s.done)
  return !!open && open.by === 'yuri'
}

/** A fresh hand «full» of any kind. It passes nothing on (busy.mjs peerWait reads it with its mail); the plan check reads it only for a merge held by name (record.mjs heldWhy). */
export const fullNow = (t, now) => {
  const f = t.full
  if (!f || typeof f !== 'object') return false
  if (typeof f.why !== 'string' || f.why.trim().length < FULL_WHY_MIN) return false
  const at = Date.parse(f.at)
  if (Number.isNaN(at)) return false
  const age = now - at
  return age >= -60000 && age <= FULL_FOR_MS
}

// The CPU guard passes no count: it reads the record plan-live wrote (2 minutes at most; older, nobody counts as busy).
const recordNow = (now) => { const r = readBusyRecord(busyFileOf(), now, 120000); return r.busy ?? {} }

/** What the turn counted for a task: «waits for Yura», the record's busy reasons, the peer wait, or «not busy». */
export function countOf(t, now, busy, free = false) {
  if (waitsForYura(t)) return { passes: true, said: 'waits for Yura' }
  // Only the record passes the turn on; the hand «full» reaches it only through busy.mjs peerWait, shown by a mail.
  const reasons = busy?.[t.id] ?? []
  if (reasons.length) {
    // Yura, 17 Dec 23:05: «сейчас тоже выполняются 5 задач каждое наверное на одном ядре». One builder was a busy reason, so each
    // task with one builder opened the turn to the next: five tasks, one builder each, the CPU 44% busy (a builder waits for its
    // model). A task whose only reason is ONE builder opens nothing: the next hand goes to a part of it, or waits for its gates.
    const builders = reasons.filter((r) => r.kind === 'builder')
    const hands = builders.reduce((n, r) => n + (r.n ?? 1), 0)
    // Yura, 18 Dec 07:42: «почему у тебя 12 задач и процессор не нагружен?». One builder holding the turn shut left the cores idle
    // while task one was a one-hand job. One builder opens the turn below it while the cores are free (nextTurnFree); under load it opens nothing, as on 17 Dec 23:05.
    if (builders.length === reasons.length && hands < 2 && !free) return { passes: false, said: busySaid(reasons) + ' (one builder opens no turn below it while the cores are busy)' }
    return { passes: true, said: busySaid(reasons) }
  }
  return { passes: false, said: busySaid([]) }
}
export const passesTheTurnOn = (t, now, busy = {}, free = false) => countOf(t, now, busy, free).passes

export const GOV_CPU_LOW_PCT = 55
export const GOV_CPU_FREEZE_PCT = 75
export const GOV_CPU_HIGH_PCT = 80
export const GOV_RAM_AVAIL_MIN_MB = 10240
/** Are the cores free for a wider turn: from under 55% busy3, until 75%, where the guard starts to freeze by the order. */
export const nextTurnFree = (busy3, prevFree) => busy3 < (prevFree ? GOV_CPU_FREEZE_PCT : GOV_CPU_LOW_PCT)

// The fallback for a caller that knows no busy3: the 1-minute load.
export const FREE_SHARE = 0.5
export const FREE_EXIT_SHARE = 0.68
// Hysteresis (Case 11, 2026-12-19): eliminates the 23:00-23:02 thrashing where load crossing 4.0 flipped turn width 2 <-> 6 every minute.
// When `busy` is passed explicitly in pure tests with no `free`, default to false so tests stay 100% deterministic (never depend on box CPU!).
import { readFileSync as __readLoad } from 'node:fs'
import { cpus as __cpus } from 'node:os'
let __prevFree = false
function freeNow(prev = __prevFree) {
  try {
    const l = parseFloat(__readLoad('/proc/loadavg', 'utf8').split(' ')[0])
    const cores = __cpus().length || 1
    const ratio = l / cores
    __prevFree = prev ? ratio <= FREE_EXIT_SHARE : ratio < FREE_SHARE
    return __prevFree
  } catch { return false }
}
export function theTurn({ approved = [], paused = [], tasks = [], now = Date.now(), busy, free, prevFree }) {
  const count = busy ?? recordNow(now)
  const isFree = free !== undefined ? free : (busy !== undefined ? false : freeNow(prevFree ?? __prevFree))
  const by = new Map(tasks.map((t) => [t.id, t]))
  const order = approved.filter((id) => by.has(id) && by.get(id).status !== 'done' && !paused.includes(id))
  const at = order.findIndex((id) => !passesTheTurnOn(by.get(id), now, count, isFree))
  return { order, first: at < 0 ? null : order[at], turn: at < 0 ? order : order.slice(0, at + 1) }
}

const YURA = 'Yura, 16 Dec 18:24: «ты должен форсировать распараллеливание задач вверху … А если нет, то ниже».'

/**
 * busy: {id: reasons} from the record (plan-live's busy.json), or null when it could not be read (unreadWhy says why).
 * unread: {id: why} for a task whose PRs could not be read (its count is not known unless a builder or a job is seen).
 */
export function mayABuilderStart({ task, approved = [], paused = [], tasks = [], now = Date.now(), load, cores, busy = {}, unread = {}, unreadWhy = '', busy3, ramAvailMb, pressure }) {
  const t = tasks.find((x) => x.id === task)
  if (!approved.includes(task) || !t) return { ok: false, why: `Task «${task}» is not in Yura's order (yuri.json «approved» and tasks.json). An urgent task goes into the order first (at its place); then a builder.` }
  if (paused.includes(task)) return { ok: false, why: `Task «${task}» is on Hold (yuri.json «paused»): no builder until it is started.` }
  if (t.status === 'done') return { ok: false, why: `Task «${task}» is done: no builder.` }
  const count = busy ?? {}
  // Prefer Meander v2 Governor metrics (busy3 + RAM + pressure) when supplied; fall back to blind load1 only when unavailable.
  const hasGov = Number.isFinite(busy3)
  const ramOk = !Number.isFinite(ramAvailMb) || ramAvailMb >= GOV_RAM_AVAIL_MIN_MB
  const pressureOk = pressure !== 'cpu' && pressure !== 'ram' && pressure !== 'both'
  const free = hasGov
    ? (busy3 < GOV_CPU_LOW_PCT && ramOk && pressureOk)
    : (Number.isFinite(load) && Number.isFinite(cores) && load < FREE_SHARE * cores)
  const { order, first, turn } = theTurn({ approved, paused, tasks, now, busy: count, free })
  const by = new Map(tasks.map((x) => [x.id, x]))
  const above = order.slice(0, Math.max(0, order.indexOf(task)))
  const counted = above.map((id) => `«${id}» (${order.indexOf(id) + 1}): ${countOf(by.get(id), now, count, free).said}`).join('; ')
  if (!turn.includes(task)) {
    // Fail-closed: when the task that stops the turn is not seen busy and its count could not be read, the refusal says why.
    const why = busy == null ? unreadWhy || 'the record of busy could not be read' : unread?.[first]
    if (why) {
      return { ok: false, why: `Task «${task}» is number ${order.indexOf(task) + 1} in Yura's order, and whether «${first}» (number ${order.indexOf(first) + 1}) above it is busy could not be counted: ${why}. No builder below it until the record is read (node daemon/plan-live.mjs writes it). Counted: ${counted}.` }
    }
    return { ok: false, why: `Task «${task}» is number ${order.indexOf(task) + 1} in Yura's order, and task «${first}» (number ${order.indexOf(first) + 1}) above it does not pass the turn on. Counted: ${counted}. ` +
      `Split «${first}» into parallel parts and give them builders. A hand «full» passes nothing on by itself; a wait for a peer session counts only while the lead's mail to it has no answer: {"why": "<20+ characters>", "peer": "<the session>"}. ${YURA}` }
  }
  if (task !== first) {
    if (hasGov) {
      if (!(busy3 < GOV_CPU_HIGH_PCT && ramOk && pressureOk)) {
        const ramStr = Number.isFinite(ramAvailMb) ? `, RAM ${(ramAvailMb / 1024).toFixed(1)} GiB` : ''
        return { ok: false, why: `Task «${task}» passes the turn on (${countOf(t, now, count).said}), and Meander v2 Governor reports pressure (busy3=${Math.round(busy3)}%${ramStr}, pressure=${pressure ?? 'unknown'}): ` +
          `a builder for it starts only while CPU busy3 < ${GOV_CPU_HIGH_PCT}%, RAM >= ${GOV_RAM_AVAIL_MIN_MB / 1024} GiB and pressure is ok${first ? `; the first task that works is «${first}»` : ''}.` }
      }
    } else if (!(load < LOAD_SHARE * cores)) {
      return { ok: false, why: `Task «${task}» passes the turn on (${countOf(t, now, count).said}), and the 1-minute load is ${Number(load).toFixed(1)} on ${cores} cores, not under 70% (${(LOAD_SHARE * cores).toFixed(1)}): ` +
        `a builder for it starts only while the cores are free${first ? `; the first task that works is «${first}»` : ''}.` }
    }
  }
  return { ok: true }
}

// The command the hook runs: the plan on stdin as JSON {task, approved, paused, tasks, now?, load, cores, busy?}; prints {ok, why?}.
// With no «busy» it reads the record plan-live wrote (MEANDER_BUSY, else stateDir/busy.json of the config). A record older than
// 45 s is renewed once by MEANDER_REFRESH (a shell command; default: node plan-live.mjs beside this file); still old, it is unread.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { spawnSync } = await import('node:child_process')
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (c) => { input += c })
  process.stdin.on('end', () => {
    const plan = JSON.parse(input)
    if (plan.busy === undefined) {
      const file = busyFileOf()
      let r = readBusyRecord(file, plan.now ?? Date.now())
      if (r.why) {
        const cmd = process.env.MEANDER_REFRESH ?? `'${process.execPath}' '${new URL('./plan-live.mjs', import.meta.url).pathname}' > /dev/null`
        const done = spawnSync('bash', ['-c', cmd], { timeout: 45000, stdio: 'ignore' })
        r = readBusyRecord(file, Date.now())
        if (r.why && done.status !== 0) r.why += ' (renewing it failed: exit ' + done.status + ')'
      }
      plan.busy = r.busy ?? null
      plan.unread = r.unread ?? {}
      plan.unreadWhy = r.why ?? ''
    }
    process.stdout.write(JSON.stringify(mayABuilderStart(plan)))
  })
}
