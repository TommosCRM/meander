// The cores of the box, for the plan pane, every 5 seconds (Yuri, 1 Dec 14:54: the next task starts when more than half of
// the cores are free; the lowest running one stands when more than 80% are busy). It does the standing itself: SIGSTOP
// on the heavy processes (tests, types, builds) of the lowest task in Yuri's order, SIGCONT when the cores free. It
// writes cores.json, which the pane shows. The next task to START is a decision it names; the lead starts it.
import { readFileSync, writeFileSync, readdirSync, readlinkSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
const DIR = '/home/claude/projects/the-crm/inbox/plan', OUT = DIR + '/cores.json'
const HEAVY = /vitest|\btsc\b|next build|eslint|playwright|review-before-push/
const sample = () => { const c = readFileSync('/proc/stat', 'utf8').split('\n')[0].split(/\s+/).slice(1).map(Number); return { idle: c[3] + c[4], all: c.reduce((a, b) => a + b, 0) } }
const hm = () => new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' })
let prev = sample(); const hist = []; let state = { stopped: [], log: [] }
try { const o = JSON.parse(readFileSync(OUT, 'utf8')); state = { stopped: o.stopped ?? [], log: o.log ?? [] } } catch {}
let branches = new Map(), branchesAt = 0, lastAct = 0
const worktrees = () => {
  if (Date.now() - branchesAt < 120000) return branches
  branchesAt = Date.now(); const m = new Map()
  try { const out = execFileSync('git', ['-C', '/home/claude/projects/the-crm', 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    let path = null; for (const l of out.split('\n')) { if (l.startsWith('worktree ')) path = l.slice(9); if (l.startsWith('branch ')) m.set(l.slice(18), path) } } catch {}
  try { const tasks = JSON.parse(readFileSync(DIR + '/tasks.json', 'utf8')); const nums = [...new Set(tasks.filter(t => t.status === 'running').flatMap(t => t.prs ?? []))]
    if (nums.length) { const q = 'query{repository(owner:"TommosCRM",name:"tommos"){' + nums.map(n => 'p' + n + ':pullRequest(number:' + n + '){number state headRefName}').join(' ') + '}}'
      const d = JSON.parse(execFileSync('gh', ['api', 'graphql', '-f', 'query=' + q], { encoding: 'utf8', timeout: 20000 })).data.repository
      for (const v of Object.values(d)) if (v && v.state === 'OPEN' && m.has(v.headRefName)) m.set('#' + v.number, m.get(v.headRefName)) } } catch {}
  branches = m; return m
}
const procs = () => readdirSync('/proc').filter(p => /^[0-9]+$/.test(p)).flatMap(p => { try { const a = readFileSync('/proc/' + p + '/cmdline', 'utf8').replace(/\0/g, ' '); if (!HEAVY.test(a)) return []
  const st = readFileSync('/proc/' + p + '/status', 'utf8'); if (!/^Uid:\s+1000\b/m.test(st)) return []; const ppid = Number(st.match(/^PPid:\s+(\d+)/m)?.[1] ?? 0); let parent = ''; try { parent = readFileSync('/proc/' + ppid + '/cmdline', 'utf8').replace(/\0/g, ' ') } catch {}
  return [{ pid: Number(p), cwd: readlinkSync('/proc/' + p + '/cwd'), cmd: a.slice(0, 80) }] } catch { return [] } })
const order = () => { try { const tasks = JSON.parse(readFileSync(DIR + '/tasks.json', 'utf8')); const y = JSON.parse(readFileSync(DIR + '/yuri.json', 'utf8'))
  const by = new Map(tasks.map(t => [t.id, t])); return (y.approved ?? []).filter(id => by.get(id)?.status === 'running' && !(y.paused ?? []).includes(id)).map(id => by.get(id)) } catch { return [] } }
// Yuri, 9 Dec 2026 13:59: the top task of his order works; the second only with the cores clearly free; a lower one only while every task above it waits for him or for someone else. The first never waits for the second.
const queue = () => { try { const tasks = JSON.parse(readFileSync(DIR + '/tasks.json', 'utf8')); const y = JSON.parse(readFileSync(DIR + '/yuri.json', 'utf8'))
  const by = new Map(tasks.map(t => [t.id, t])); return (y.approved ?? []).filter(id => by.get(id) && by.get(id).status !== 'done' && !(y.paused ?? []).includes(id)).map(id => by.get(id)) } catch { return [] } }
const waitsOnOthers = t => (t.left ?? []).length > 0 && (t.left ?? []).every(s => /^(Ждёт:|Фронт:)/.test(s.trim()))
// Yuri, 9 Dec 2026 14:34: «если две работают и капасити есть — берёшь следующую в списке и т. д.» The width of the turn grows by one task
// while the cores are free (less than half busy for a minute, one step in 3 min) and falls by one when they are full (over 80% for 3 min).
// A task that waits for Yuri or for someone else takes no place in the width.
const turnOf = (q, width) => { const turn = []; for (const t of q) { if (turn.filter(x => !waitsOnOthers(x)).length >= width) break; turn.push(t) } return turn }
let width = 1, lastWidth = 0
const dirsOf = (t, wt) => [...(t.trees ?? []), ...(t.dirs ?? []), ...(t.prs ?? []).map(n => wt.get('#' + n)).filter(Boolean)]
// Pause: the lowest task's heavy processes go into a cgroup of that task, and the cgroup is frozen (cgroup.freeze = 1).
// A frozen process keeps its memory and its place; nothing is killed, no signal reaches it or the shell that waits on it
// (the shell is not moved). New children of a frozen process are frozen with it. Back: cgroup.freeze = 0.
const BASE = '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice'
const cgOf = (task) => BASE + '/tommos-pause-' + task.replace(/[^a-z0-9-]/gi, '')
const signal = (pids, sig, task) => {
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
  const tasks = order(), wt = worktrees(), ps = procs()
  const heavyOf = t => ps.filter(p => dirsOf(t, wt).some(d => p.cwd === d || p.cwd.startsWith(d + '/')))
  const mapped = new Set(tasks.flatMap(t => heavyOf(t).map(p => p.pid)))
  // The deploy's smoke and the gates' runners are never paused (lead, 7 Dec 18:27: a frozen smoke leaves production unread).
  const loose = ps.filter(p => !mapped.has(p.pid) && !p.cwd.startsWith('/home/claude/actions-runner'))
  const running = [...tasks.map((t, i) => ({ t, i, ps: heavyOf(t) })), { t: { id: 'no-task', title: 'Процессы без задачи' }, i: 999, ps: loose }].filter(x => x.ps.length)
  let verdict = 'ядра в норме'
  // Stand the lowest: more than 80% busy for three minutes; never the first in the order; one step a minute.
  if (hist.length >= 36 && busy3 > 0.8 && Date.now() - lastAct > 60000) {
    // A task whose processes take less than half a core is not paused: pausing it frees nothing (a measure that waits on the network).
    const cpuOf = x => { try { return Number(execFileSync('ps', ['-o', 'pcpu=', '-p', x.ps.map(p => p.pid).join(',')], { encoding: 'utf8' }).split('\n').reduce((a, b) => a + (Number(b) || 0), 0)) } catch { return 0 } }
    const low = running.filter(x => x.i > 0 && !state.stopped.some(s => s.task === x.t.id) && cpuOf(x) >= 50).pop()
    if (low) { signal(low.ps.map(p => p.pid), 'SIGSTOP', low.t.id); state.stopped.push({ task: low.t.id, title: low.t.title, since: hm(), pids: low.ps.map(p => p.pid) }); say('пауза «' + low.t.title + '»: ядра заняты на ' + Math.round(busy3 * 100) + '% три минуты'); lastAct = Date.now() }
  }
  // Free the highest stood one: more than half of the cores free for a minute.
  if (state.stopped.length && hist.length >= 12 && busy1 < 0.5 && Date.now() - lastAct > 60000) {
    const ids = tasks.map(t => t.id); state.stopped.sort((a, b) => ids.indexOf(a.task) - ids.indexOf(b.task))
    const up = state.stopped.find(s => s.why !== 'order'); if (up) { state.stopped = state.stopped.filter(s => s !== up); signal(up.pids, 'SIGCONT', up.task); say('снята пауза «' + up.title + '»: свободно ' + Math.round((1 - busy1) * 100) + '% ядер'); lastAct = Date.now() }
  }
  // Out of turn: a task below the turn has its heavy processes frozen at once, whatever the cores; back when its turn comes.
  const q = queue(), own = q.filter(t => !waitsOnOthers(t)).length
  if (hist.length >= 12 && busy1 < 0.5 && width < own && Date.now() - lastWidth > 30000) { width++; lastWidth = Date.now(); say('ядра свободны: в очередь берётся задача №' + width) }
  if (hist.length >= 36 && busy3 > 0.8 && width > 1 && Date.now() - lastWidth > 180000) { width--; lastWidth = Date.now(); say('ядра заняты: в очереди ' + width) }
  // Yuri, 9 Dec 13:59 and 15 Dec 15:22: at most the two top tasks; «запиши надежно в правила». The width never passes 2.
  if (width > Math.min(2, Math.max(1, own))) width = Math.min(2, Math.max(1, own))
  const turn = turnOf(q, width), inTurn = new Set(turn.map(t => t.id))
  for (const x of running) { if (x.i === 999 || inTurn.has(x.t.id) || state.stopped.some(s => s.task === x.t.id)) continue; signal(x.ps.map(p => p.pid), 'SIGSTOP', x.t.id); state.stopped.push({ task: x.t.id, title: x.t.title, since: hm(), pids: x.ps.map(p => p.pid), why: 'order' }); say('вне очереди «' + x.t.title + '»: стоит, пока выше идут задачи') }
  for (const s of [...state.stopped]) if (s.why === 'order' && inTurn.has(s.task)) { signal(s.pids, 'SIGCONT', s.task); state.stopped = state.stopped.filter(x => x !== s); say('очередь пришла: «' + s.title + '»') }
  // A paused task stays paused: a heavy process it starts after the pause joins its frozen cgroup.
  for (const s of state.stopped) { const t = tasks.find(x => x.id === s.task); if (!t) continue; const fresh = heavyOf(t).map(p => p.pid).filter(pid => !s.pids.includes(pid)); if (fresh.length) { signal(fresh, 'SIGSTOP', s.task); s.pids.push(...fresh) } }
  state.stopped = state.stopped.filter(s => s.pids.some(pid => existsSync('/proc/' + pid)))
  if (state.stopped.length) verdict = 'стоит ' + state.stopped.length + ' по ядрам'
  else if (busy3 > 0.8) verdict = 'заняты больше 80%: следующую не начинаю'
  else if (busy1 < 0.5) verdict = 'свободно больше половины: можно начать следующую'
  const [l1] = readFileSync('/proc/loadavg', 'utf8').split(' ')
  writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), busy1: Math.round(busy1 * 100), busy3: Math.round(busy3 * 100), load: Number(l1), cores: os.cpus().length, verdict, turn: turn.map(t => t.id), width, running: running.map(x => ({ task: x.t.id, n: x.ps.length })), stopped: state.stopped, log: state.log }))
}, 5000)
