// NOT RUN since Meander v2 (19 Dec 2026): the one guard is governorLoop of app/src/main.ts (meander.service); meander-cores.service is
// disabled, and two guards on one cores.json would fight. Its order, its places and its owners are main.ts's own, by import
// (the-pause.mjs); its thresholds, cooldowns and thaws are the old ones: main.ts alone holds the rules of 22 Dec about them.
//
// The cores of the box, for the plan pane, every 5 seconds (Yuri, 1 Dec 14:54: the next task starts when more than half of
// the cores are free; the lowest running one stands when more than 80% are busy). It does the standing itself: SIGSTOP
// on the heavy processes (tests, types, builds) of the lowest task in Yuri's order, SIGCONT when the cores free. It
// writes cores.json, which the pane shows. The next task to START is a decision it names; the lead starts it.
import { readFileSync, writeFileSync, readdirSync, readlinkSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import { theTurn, nextTurnFree } from './the-turn.mjs'
import { ownerOf, pickToPause, looseProcs, holdsABoxLock, placesOf, whereOf, worktreesOf } from './the-pause.mjs'
// MEANDER_CORES_DRY=1: a dry run that freezes and frees nothing (for a look at what it would do; cores.json says «dry»).
const DRY = process.env.MEANDER_CORES_DRY === '1'
// The settings of this box (~/.config/meander/config.json, or MEANDER_CONFIG); the plan's folder of Tommos when there is none.
let C = {}; try { C = JSON.parse(readFileSync(process.env.MEANDER_CONFIG ?? os.homedir() + '/.config/meander/config.json', 'utf8')) } catch {}
const DIR = C.planDir ?? '/home/claude/projects/the-crm/inbox/plan', OUT = DIR + '/cores.json'
const REPO_DIR = C.repoDir ?? '/home/claude/projects/the-crm', STATE = C.stateDir ?? os.homedir() + '/.local/state/meander'
const HEAVY = /vitest|\btsc\b|next build|eslint|playwright|review-before-push/
const sample = () => { const c = readFileSync('/proc/stat', 'utf8').split('\n')[0].split(/\s+/).slice(1).map(Number); return { idle: c[3] + c[4], all: c.reduce((a, b) => a + b, 0) } }
const hm = () => new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' })
let prev = sample(); const hist = []; let state = { stopped: [], log: [] }
try { const o = JSON.parse(readFileSync(OUT, 'utf8')); state = { stopped: o.stopped ?? [], log: o.log ?? [] } } catch {}
let branches = worktreesOf(''), branchesAt = 0, lastAct = 0
// The worktrees of the repository (branch to folder), read every 2 minutes. Whose a branch is comes from plan-live.mjs (where.json:
// the open PRs' branches, the PRs, the worktrees the live builders' briefs name): no read of GitHub here (17 Dec: the guard's own
// GraphQL read broke on «tommos-site#389» and on the rate limit, and every builder's tests stood as «no task»).
const worktrees = () => {
  if (Date.now() - branchesAt < 120000) return branches
  branchesAt = Date.now(); branches = worktreesOf('')
  try { branches = worktreesOf(execFileSync('git', ['-C', REPO_DIR, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })) } catch {}
  return branches
}
const whereNow = () => { try { return JSON.parse(readFileSync(STATE + '/where.json', 'utf8')) } catch { return {} } }
// The command lines of a process and its parents, up to 12: a script of the lead names its PR there («merge-with-the-lock.sh 3750»).
const chainOf = (pid) => { const chain = [], cwds = [], pids = []; let p = pid
  for (let k = 0; k < 12 && p > 1; k++) { try { chain.push(readFileSync('/proc/' + p + '/cmdline', 'utf8').replace(/\0/g, ' ').trim()); pids.push(p); if (k) { try { cwds.push(readlinkSync('/proc/' + p + '/cwd')) } catch {} } p = Number(readFileSync('/proc/' + p + '/status', 'utf8').match(/^PPid:\s+(\d+)/m)?.[1] ?? 0) } catch { break } }
  return { chain, cwds, pids } }
// A group holds a lock of the box when a process of it or of its parents has the gate's or the mirror's lock open.
const fdsOf = (pid) => { try { return readdirSync('/proc/' + pid + '/fd').map(f => { try { return readlinkSync('/proc/' + pid + '/fd/' + f) } catch { return '' } }) } catch { return [] } }
const lockedOf = (x) => holdsABoxLock([...new Set(x.ps.flatMap(p => p.pids ?? [p.pid]))].flatMap(fdsOf))
const procs = () => readdirSync('/proc').filter(p => /^[0-9]+$/.test(p)).flatMap(p => { try { const a = readFileSync('/proc/' + p + '/cmdline', 'utf8').replace(/\0/g, ' '); if (!HEAVY.test(a)) return []
  const st = readFileSync('/proc/' + p + '/status', 'utf8'); if (!/^Uid:\s+1000\b/m.test(st)) return []; const ppid = Number(st.match(/^PPid:\s+(\d+)/m)?.[1] ?? 0); let parent = ''; try { parent = readFileSync('/proc/' + ppid + '/cmdline', 'utf8').replace(/\0/g, ' ') } catch {}
  return [{ pid: Number(p), cwd: readlinkSync('/proc/' + p + '/cwd'), cmd: a.slice(0, 100), ...chainOf(Number(p)) }] } catch { return [] } })
const order = () => { try { const tasks = JSON.parse(readFileSync(DIR + '/tasks.json', 'utf8')); const y = JSON.parse(readFileSync(DIR + '/yuri.json', 'utf8'))
  return placesOf({ tasks, approved: y.approved ?? [], paused: y.paused ?? [] }) } catch { return [] } }
// The turn is Yura's one rule (daemon/the-turn.mjs, the same the hook of Agent reads; Yura, 16 Dec 13:25 and 18:24): the order up
// to and including the first task that neither waits for him nor writes a fresh «full». No fixed width. The load is not read
// here: its width goes by busy3, and the 80%-for-3-minutes pause below holds the cores.
let freeTurn = false
const turnNow = (busy3) => { try { const tasks = JSON.parse(readFileSync(DIR + '/tasks.json', 'utf8')); const y = JSON.parse(readFileSync(DIR + '/yuri.json', 'utf8'))
  return theTurn({ approved: y.approved ?? [], paused: y.paused ?? [], tasks: Array.isArray(tasks) ? tasks : tasks.tasks ?? [], now: Date.now(), free: freeTurn = nextTurnFree(busy3 * 100, freeTurn) }) } catch { return null } }
let lastTurn = '', lastRead = null
// Pause: the lowest task's heavy processes go into a cgroup of that task, and the cgroup is frozen (cgroup.freeze = 1).
// A frozen process keeps its memory and its place; nothing is killed, no signal reaches it or the shell that waits on it
// (the shell is not moved). New children of a frozen process are frozen with it. Back: cgroup.freeze = 0.
const BASE = '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice'
const cgOf = (task) => BASE + '/tommos-pause-' + task.replace(/[^a-z0-9-]/gi, '')
const signal = (pids, sig, task) => {
  if (DRY) return
  const cg = cgOf(task)
  try { execFileSync('mkdir', ['-p', cg]) } catch {}
  if (sig === 'SIGSTOP') { for (const pid of pids) { try { writeFileSync(cg + '/cgroup.procs', String(pid)) } catch {} } try { writeFileSync(cg + '/cgroup.freeze', '1') } catch {} }
  else { try { writeFileSync(cg + '/cgroup.freeze', '0') } catch {} }
}
const say = (text) => { state.log = [...state.log, { at: hm(), text }].slice(-12) }
setInterval(() => {
  const now = sample(); const busy = 1 - (now.idle - prev.idle) / Math.max(1, now.all - prev.all); prev = now
  hist.push(busy); if (hist.length > 36) hist.shift()
  const avg = n => hist.slice(-n).reduce((a, b) => a + b, 0) / Math.min(n, hist.length)
  const busy1 = avg(12), busy3 = avg(36)
  const places = order(), tasks = places.map(x => x.t), wt = worktrees(), ps = procs(), w = whereNow()
  let all = []; try { all = JSON.parse(readFileSync(DIR + '/tasks.json', 'utf8')) } catch {}
  const where = whereOf({ tasks: all, record: w, worktrees: wt, repoDir: REPO_DIR })
  // The deploy's smoke and the gates' runners are never paused (lead, 7 Dec 18:27: a frozen smoke leaves production unread).
  const owned = ps.filter(p => !p.cwd.startsWith('/home/claude/actions-runner')).map(p => ({ ...p, task: ownerOf(p, where) }))
  const heavyOf = t => owned.filter(p => p.task === t.id)
  const loose = owned.filter(p => !p.task || !tasks.some(t => t.id === p.task))
  const running = [...places.map(({ t, i }) => ({ t, i, ps: heavyOf(t) })), { t: { id: 'no-task', title: 'Процессы без задачи' }, i: 999, ps: loose }].filter(x => x.ps.length)
  let verdict = 'ядра в норме'
  // A plan it cannot read freezes and frees nothing by the order (fail-open for the guard; the hook is the one that refuses).
  const got = turnNow(busy3), read = got ?? lastRead ?? { turn: [], first: null }; if (got) lastRead = got
  const turn = read.turn, inTurn = new Set(turn)
  // Stand the lowest: more than 80% busy for three minutes; never the first in the order, never the first task of the turn
  // that does not pass the turn on (the one meant to take every core); one step a minute.
  if (hist.length >= 36 && busy3 > 0.8 && Date.now() - lastAct > 60000) {
    // A task whose processes take less than half a core is not paused: pausing it frees nothing (a measure that waits on the network).
    const cpuOf = x => { try { return Number(execFileSync('ps', ['-o', 'pcpu=', '-p', x.ps.map(p => p.pid).join(',')], { encoding: 'utf8' }).split('\n').reduce((a, b) => a + (Number(b) || 0), 0)) } catch { return 0 } }
    // The lowest first: the processes of no task, then the lowest task up; task one never (Yura, 16 Dec 13:25). The first task of
    // the turn is no exception: on 17 Dec 13:45 that rule kept a lower task running and paused the third.
    const low = pickToPause({ running, stopped: state.stopped, cpuOf, lockedOf })
    if (low) { signal(low.ps.map(p => p.pid), 'SIGSTOP', low.t.id); state.stopped.push({ task: low.t.id, title: low.t.title, since: hm(), pids: low.ps.map(p => p.pid) }); say('пауза «' + low.t.title + '»: ядра заняты на ' + Math.round(busy3 * 100) + '% три минуты'); lastAct = Date.now() }
  }
  // Free the highest stood one: more than half of the cores free for a minute.
  if (state.stopped.length && hist.length >= 12 && busy1 < 0.5 && Date.now() - lastAct > 60000) {
    const ids = tasks.map(t => t.id); state.stopped.sort((a, b) => ids.indexOf(a.task) - ids.indexOf(b.task))
    const up = state.stopped.find(s => s.why !== 'order'); if (up) { state.stopped = state.stopped.filter(s => s !== up); signal(up.pids, 'SIGCONT', up.task); say('снята пауза «' + up.title + '»: свободно ' + Math.round((1 - busy1) * 100) + '% ядер'); lastAct = Date.now() }
  }
  // Out of turn (Case 11, 2026-12-19): NEVER freeze when cores are idle! Only order-freeze under real CPU pressure (busy3 >= 75%).
  if (got && turn.join(' ') !== lastTurn) { if (lastTurn) say('очередь: ' + turn.length + (read.first ? ' (до «' + read.first + '»)' : '')); lastTurn = turn.join(' ') }
  if (got && hist.length >= 12 && busy3 >= 0.75 && Date.now() - lastAct > 60000) for (const x of running) { if (x.i === 999 || inTurn.has(x.t.id) || state.stopped.some(s => s.task === x.t.id) || lockedOf(x)) continue; signal(x.ps.map(p => p.pid), 'SIGSTOP', x.t.id); state.stopped.push({ task: x.t.id, title: x.t.title, since: hm(), pids: x.ps.map(p => p.pid), why: 'order' }); say('вне очереди «' + x.t.title + '»: busy3=' + Math.round(busy3 * 100) + '%'); lastAct = Date.now(); break }
  if (got) for (const s of [...state.stopped]) if (s.why === 'order' && (inTurn.has(s.task) || (hist.length >= 12 && busy3 < 0.55))) { signal(s.pids, 'SIGCONT', s.task); state.stopped = state.stopped.filter(x => x !== s); say('очередь/ядра свободны: «' + s.title + '»'); lastAct = Date.now() }
  // A paused task stays paused: a heavy process it starts after the pause joins its frozen cgroup.
  for (const s of state.stopped) { const t = tasks.find(x => x.id === s.task); if (!t) continue; const fresh = heavyOf(t).map(p => p.pid).filter(pid => !s.pids.includes(pid)); if (fresh.length) { signal(fresh, 'SIGSTOP', s.task); s.pids.push(...fresh) } }
  state.stopped = state.stopped.filter(s => s.pids.some(pid => existsSync('/proc/' + pid)))
  if (state.stopped.length) verdict = 'стоит ' + state.stopped.length + ' по ядрам'
  else if (busy3 > 0.8) verdict = 'заняты больше 80%: следующую не начинаю'
  else if (busy1 < 0.5) verdict = 'свободно больше половины: можно начать следующую'
  const [l1] = readFileSync('/proc/loadavg', 'utf8').split(' ')
  writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), ...(DRY ? { dry: true } : {}), busy1: Math.round(busy1 * 100), busy3: Math.round(busy3 * 100), load: Number(l1), cores: os.cpus().length, verdict, turn, width: turn.length, first: read.first, running: running.map(x => ({ task: x.t.id, n: x.ps.length, ...(x.i === 999 ? { procs: looseProcs(x.ps) } : {}) })), stopped: state.stopped, log: state.log }))
}, 5000)
