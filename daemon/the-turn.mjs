// The turn of Yura's order: ONE rule, read by the hook of Agent (check/a-builder-works-only-the-top-tasks.py, through the
// command at the bottom) and by the CPU guard (daemon/the-cores.mjs, by import). Copy this file beside the-cores.mjs wherever
// that one runs.
//
// Yura, 16 Dec 2026 13:25: all free cores go to task one while more cores make it faster; only the cores it cannot use go to
// task two, and so on. 18:08: the lead «не должен мочь» start a builder past the order. 18:24: «ты должен форсировать
// распараллеливание задач вверху. Первые две (даже одна) - это правильный выбор если параллеливание работает и дает прирост.
// А если нет, то ниже.» No fixed limit of two.
//
// - The order: yuri.json «approved», minus «paused», minus done (and minus an id tasks.json does not have).
// - A task passes the turn on when it waits for Yura (status «blocked», or its first open step is «by: yuri»), or when its
//   «full» says it cannot use more cores now: { "why": "<the serial step or outside wait that holds it, 20+ characters>",
//   "at": "<ISO>" }, written by the lead and valid for 30 minutes from «at».
// - The turn: the order up to and including the first task that does not pass the turn on.
// - A builder starts only for a task in the turn; for any task but that first one, only while the 1-minute load is under 70%
//   of the cores.
export const FULL_FOR_MS = 30 * 60 * 1000
export const FULL_WHY_MIN = 20
export const LOAD_SHARE = 0.7

export const waitsForYura = (t) => {
  if (t.status === 'blocked') return true
  const open = (t.steps ?? []).find((s) => !s.done)
  return !!open && open.by === 'yuri'
}

export const fullNow = (t, now) => {
  const f = t.full
  if (!f || typeof f !== 'object') return false
  if (typeof f.why !== 'string' || f.why.trim().length < FULL_WHY_MIN) return false
  const at = Date.parse(f.at)
  if (Number.isNaN(at)) return false
  const age = now - at
  return age >= -60000 && age <= FULL_FOR_MS
}

export const passesTheTurnOn = (t, now) => waitsForYura(t) || fullNow(t, now)

export function theTurn({ approved = [], paused = [], tasks = [], now = Date.now() }) {
  const by = new Map(tasks.map((t) => [t.id, t]))
  const order = approved.filter((id) => by.has(id) && by.get(id).status !== 'done' && !paused.includes(id))
  const at = order.findIndex((id) => !passesTheTurnOn(by.get(id), now))
  return { order, first: at < 0 ? null : order[at], turn: at < 0 ? order : order.slice(0, at + 1) }
}

const YURA = 'Yura, 16 Dec 18:24: «ты должен форсировать распараллеливание задач вверху … А если нет, то ниже».'

export function mayABuilderStart({ task, approved = [], paused = [], tasks = [], now = Date.now(), load, cores }) {
  const t = tasks.find((x) => x.id === task)
  if (!approved.includes(task) || !t) return { ok: false, why: `Task «${task}» is not in Yura's order (yuri.json «approved» and tasks.json). An urgent task goes into the order first (at its place); then a builder.` }
  if (paused.includes(task)) return { ok: false, why: `Task «${task}» is paused by Yura (yuri.json «paused»): no builder until he starts it.` }
  if (t.status === 'done') return { ok: false, why: `Task «${task}» is done: no builder.` }
  const { order, first, turn } = theTurn({ approved, paused, tasks, now })
  if (!turn.includes(task)) {
    return { ok: false, why: `Task «${task}» is number ${order.indexOf(task) + 1} in Yura's order, and task «${first}» (number ${order.indexOf(first) + 1}) above it is not full: it does not wait for Yura and has no fresh «full». ` +
      `Split «${first}» into parallel parts and give them builders, or write its «full»: {"why": "<the serial step or outside wait that holds it>", "at": "<now, ISO>"} in tasks.json (valid 30 minutes). ${YURA}` }
  }
  if (task !== first && !(load < LOAD_SHARE * cores)) {
    return { ok: false, why: `Task «${task}» passes the turn on (it waits for Yura or is full), and the 1-minute load is ${Number(load).toFixed(1)} on ${cores} cores, not under 70% (${(LOAD_SHARE * cores).toFixed(1)}): ` +
      `a builder for it starts only while the cores are free${first ? `; the first task that works is «${first}»` : ''}.` }
  }
  return { ok: true }
}

// The command the hook runs: the plan on stdin as JSON {task, approved, paused, tasks, now?, load, cores}; prints {ok, why?}.
if (import.meta.url === `file://${process.argv[1]}`) {
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (c) => { input += c })
  process.stdin.on('end', () => { process.stdout.write(JSON.stringify(mayABuilderStart(JSON.parse(input)))) })
}
