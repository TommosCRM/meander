// What really runs now, for the pane «План Tommos». Read only: GitHub (GraphQL, the deploys), the builders' transcripts' age, the worktrees' newest file.
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync, readdirSync, readlinkSync, openSync, readSync, closeSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'
import { proveSteps, stepKey, readMail } from './steps.mjs'
import { joinPrs, ownSteps, scanBuilders, waitLine, holdsNag, allProven, markDone } from './record.mjs'
// The settings of this box: ~/.config/meander/config.json (or MEANDER_CONFIG), as meander.config.example.json shows.
const C = JSON.parse(readFileSync(process.env.MEANDER_CONFIG ?? joinPath(homedir(), '.config/meander/config.json'), 'utf8'))
const [OWNER, NAME] = C.repo.split('/')
const DIR = C.planDir, T = C.taskOutputs
// Config keys for the proof of steps (all optional): sqlRead (a command that takes SQL as its last argument), mailDir, versionUrl, stateDir.
const STATE = C.stateDir ?? joinPath(homedir(), '.local/state/meander')
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
const run = (cmd, args) => new Promise(ok => execFile(cmd, args, { timeout: 20000, maxBuffer: 4e6 }, (e, out) => ok(e && !out ? null : out)))
const tasks = JSON.parse(readFileSync(DIR + '/tasks.json', 'utf8'))
let approved = []
try { approved = JSON.parse(readFileSync(DIR + '/' + C.approvalsFile, 'utf8')).approved ?? [] } catch {}
const live = tasks.filter(t => approved.includes(t.id) && t.status !== 'done')
// A PR joins its task by itself (a «Task: <id>» line, the id in the title or body, a branch in the task's trees); a join is kept in joined.json, so a merged PR stays with its task.
const joinedFile = joinPath(STATE, 'joined.json')
const joined = readJson(joinedFile, {})
const prQuery = ns => 'query{repository(owner:"' + OWNER + '",name:"' + NAME + '"){' + ns.map(n => 'p' + n + ':pullRequest(number:' + n + '){number state isDraft mergedAt baseRefName mergeCommit{oid} commits(last:1){nodes{commit{checkSuites(first:30){nodes{checkRuns(first:10){nodes{name status conclusion startedAt}}}}}}}}').join(' ') + '}}'
const known = [...new Set(live.flatMap(t => [...(t.prs ?? []), ...(joined[t.id] ?? [])]))]
const [gq, dep, openJson] = await Promise.all([
  known.length ? run('gh', ['api', 'graphql', '-f', 'query=' + prQuery(known)]) : null,
  run('gh', ['run', 'list', '--repo', C.repo, '--workflow', 'deploy.yml', '--limit', '12', '--json', 'status,conclusion,createdAt']),
  run('gh', ['api', 'repos/' + C.repo + '/pulls?state=open&per_page=100']), // REST: its own rate bucket, apart from GraphQL's
])
let openPrs = []; try { openPrs = (openJson ? JSON.parse(openJson) : []).map(p => ({ number: p.number, title: p.title, body: p.body, headRefName: p.head?.ref })) } catch {}
let joinedChanged = false
for (const [id, ns] of joinPrs(live, openPrs)) { const all = [...new Set([...(joined[id] ?? []), ...ns])]; if (all.length !== (joined[id] ?? []).length) { joined[id] = all; joinedChanged = true } }
const prs = [...new Set(live.flatMap(t => [...(t.prs ?? []), ...(joined[t.id] ?? [])]))]
const data = gq ? JSON.parse(gq).data?.repository ?? {} : {}
const fresh = prs.filter(n => !known.includes(n))
if (fresh.length) { const g2 = await run('gh', ['api', 'graphql', '-f', 'query=' + prQuery(fresh)]); try { Object.assign(data, JSON.parse(g2).data?.repository ?? {}) } catch {} }
try { if (joinedChanged) { mkdirSync(STATE, { recursive: true }); writeFileSync(joinedFile, JSON.stringify(joined)) } } catch {}
const deploys = dep ? JSON.parse(dep) : []
const of = n => {
  const p = data['p' + n]
  if (!p) return null
  const runs = (p.commits?.nodes?.[0]?.commit?.checkSuites?.nodes ?? []).flatMap(s => s.checkRuns?.nodes ?? [])
  // GitHub keeps no order of runs by itself: the newest of a name is the one that stands.
  const last = name => runs.filter(r => r.name === name).sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))[0] ?? null
  const isLive = !!p.mergedAt && deploys.some(d => d.conclusion === 'success' && Date.parse(d.createdAt) >= Date.parse(p.mergedAt) - 5000)
  return { n, mergeOid: p.mergeCommit?.oid ?? null, state: p.state, draft: p.isDraft, base: p.baseRefName, merged: p.state === 'MERGED', mergedAt: p.mergedAt, live: isLive, check: last('check'), review: last('review') }
}
// The folders where a process of ours runs now: a builder is silent in its transcript while its types or tests run.
const cwds = readdirSync('/proc').filter(p => /^[0-9]+$/.test(p)).flatMap(p => { try { const a = readFileSync('/proc/' + p + '/cmdline', 'utf8'); return /tsc|vitest|review-before-push|eslint|playwright/.test(a) ? [readlinkSync('/proc/' + p + '/cwd')] : [] } catch { return [] } })
const runsIn = d => cwds.some(c => c === d || c.startsWith(d + '/'))
// A builder is a Claude Code Agent run whose first prompt line is «task: <id>»: a transcript (or a task output) written in the last 3 minutes. Only the first line and the mtime are read.
const projectDirs = C.agentsDir ? [C.agentsDir] : [joinPath(homedir(), '.claude/projects', (C.repoDir ?? '').replace(/\//g, '-'))]
const listDir = d => { try { return readdirSync(d) } catch { return [] } }
const transcripts = () => [...projectDirs.flatMap(d => listDir(d).map(s => joinPath(d, s, 'subagents')).flatMap(sd => listDir(sd).filter(f => f.endsWith('.jsonl')).map(f => joinPath(sd, f)))),
  ...listDir(T.replace(/[^/]+\/tasks\/$/, '')).map(s => joinPath(T.replace(/[^/]+\/tasks\/$/, ''), s, 'tasks')).flatMap(td => listDir(td).filter(f => f.endsWith('.output')).map(f => joinPath(td, f)))]
const headOf = p => { const fd = openSync(p, 'r'); try { const b = Buffer.alloc(16384); const n = readSync(fd, b, 0, b.length, 0); const s = b.toString('utf8', 0, n); const i = s.indexOf('\n'); return i < 0 ? s : s.slice(0, i) } finally { closeSync(fd) } }
const builders = scanBuilders({ list: transcripts, mtime: p => statSync(p).mtimeMs, head: headOf }, Date.now(), live.map(t => t.id))
const ages = async t => {
  const out = []
  if (builders.has(t.id)) out.push({ who: 'сборщик', s: 0 })
  for (const a of t.agents ?? []) { try { const P = T.replace(/[^/]+\/tasks\/$/, ''); const f = [T, ...readdirSync(P).map(d => P + d + '/tasks/')].map(d => d + a + '.output').find(x => { try { statSync(x); return true } catch { return false } }); if (f) out.push({ who: 'сборщик', s: Math.round((Date.now() - statSync(f).mtimeMs) / 1000) }) } catch {} }
  for (const d of t.trees ?? []) if (runsIn(d)) out.push({ who: 'сборщик', s: 0 })
  for (const d of t.dirs ?? []) if (runsIn(d)) out.push({ who: 'фронт', s: 0 })
  for (const d of t.dirs ?? []) {
    if (!existsSync(d)) continue
    const f = await run('bash', ['-c', 'find "$1" -path "*/node_modules" -prune -o -path "*/.git" -prune -o -path "*/.next" -prune -o -type f \\( -name "*.ts" -o -name "*.tsx" -o -name "*.css" -o -name "*.sql" -o -name "*.md" \\) -mmin -4 -print -quit', 'x', d])
    if (f && f.trim()) out.push({ who: 'фронт', s: 0 })
  }
  return out
}
// The record for the steps: the slow reads (database, production's commit, GitHub's compare) are kept in cache.json by steps-refresh.mjs, which runs detached; this file only reads that cache and never waits.
import { spawn } from 'node:child_process'
const provenFile = joinPath(STATE, 'proven.json'), cacheFile = joinPath(STATE, 'cache.json'), lockFile = joinPath(STATE, 'refresh.lock')
const sticky = new Set(readJson(provenFile, []))
let provenChanged = false
const cache = readJson(cacheFile, {})
const closedPr = new Set(prs.filter(n => data['p' + n]?.state === 'CLOSED'))
const ownOf = t => ownSteps(t, joined[t.id], closedPr)
const allSteps = live.flatMap(t => ownOf(t).map(s => ({ t, s })))
const open = allSteps.filter(x => !sticky.has(stepKey(x.s)))
const versions = [...new Set(open.map(x => x.s.migration).filter(Boolean))].sort()
const age = (p) => { try { return Date.now() - statSync(p).mtimeMs } catch { return Infinity } }
if (Date.now() - (cache.at ?? 0) > 60000 && age(lockFile) > 90000) {
  try { mkdirSync(STATE, { recursive: true }); spawn(process.execPath, [new URL('./steps-refresh.mjs', import.meta.url).pathname], { detached: true, stdio: 'ignore', env: process.env }).unref() } catch {}
}
const migs = cache.migrations ?? {}
const ctx = {
  migrations: !versions.length ? new Set() : versions.every(v => v in migs) ? new Set(versions.filter(v => migs[v])) : null,
  ancestors: new Map(prs.map(of).filter(p => p?.merged && p.mergeOid).flatMap(p => { const r = cache.anc?.[p.mergeOid] === true ? true : cache.deployed && cache.anc?.[p.mergeOid + '>' + cache.deployed] === false ? false : undefined; return r === undefined ? [] : [[p.mergeOid, r]] })),
  mail: null,
}
if (open.some(x => x.s.mail)) ctx.mail = readMail({ exists: existsSync, list: readdirSync, mtime: p => statSync(p).mtimeMs, head: p => readFileSync(p, 'utf8').slice(0, 600) }, C.mailDir, C.leadSession)
const finished = []
const answer = { at: new Date().toISOString(), ok: !!gq || !prs.length, tasks: {} }
for (const t of live) {
  const ps = [...new Set([...(t.prs ?? []), ...(joined[t.id] ?? [])])].map(of).filter(Boolean)
  const now = [], waits = []
  const at = new Set((await ages(t)).filter(a => a.s < 180).map(a => a.who))
  for (const who of at) now.push({ text: who + ' пишет' })
  for (const p of ps) {
    if (p.merged) { if (!p.live) now.push({ text: 'выкладка #' + p.n, since: p.mergedAt }); continue }
    if (p.state !== 'OPEN' || p.draft) continue
    if (p.check?.status === 'IN_PROGRESS') now.push({ text: 'тесты #' + p.n, since: p.check.startedAt })
    else if (p.check?.conclusion === 'FAILURE') waits.push({ text: '#' + p.n + ': тесты красные' })
    else if (p.check?.status === 'QUEUED') waits.push({ text: '#' + p.n + ' ждёт места в проверке тестами' })
    if (p.review?.status === 'IN_PROGRESS') now.push({ text: 'смысловая проверка #' + p.n, since: p.review.startedAt })
    else if (p.review?.conclusion === 'FAILURE') waits.push({ text: '#' + p.n + ': смысловая проверка отказала' })
    if (p.check?.conclusion === 'SUCCESS' && p.review?.conclusion === 'SUCCESS') waits.push({ text: '#' + p.n + ' зелёный, ждёт слияния' })
    if (!p.check && !p.review && p.base !== 'main') waits.push({ text: '#' + p.n + ' ждёт другого PR' })
  }
  const by = new Map(ps.map(p => [p.n, p]))
  const own = ownOf(t)
  const { steps, proved } = proveSteps({ own, by, ctx, sticky, at, status: t.status })
  for (const k of proved) { sticky.add(k); provenChanged = true }
  // «Ждёт» is computed from the record: the first unproven step of a running task decides the line; a hand-written «left» is never read.
  const w = waitLine({ own, steps, by, builder: builders.get(t.id) ?? null, status: t.status })
  const first = steps.findIndex(s => !s.done)
  if (w.line && first >= 0) steps[first].label += ' — ' + w.line
  if (w.kind === 'wait') waits.unshift({ text: w.line })
  if (w.kind === 'builder' && !now.some(a => a.text.startsWith('Сборщик работает'))) now.unshift({ text: w.line, since: new Date(builders.get(t.id)).toISOString() })
  // A task whose every step the record proves is done; the daemon is the one writer of that field.
  if (allProven(steps) && t.status !== 'done') finished.push(t.id)
  answer.tasks[t.id] = { working: now.length > 0, now, waits, steps, line: w.line ?? '', nag: !(now.length > 0) && !holdsNag(w.line) }
}
try { if (finished.length) { const f = DIR + '/tasks.json'; const text = readFileSync(f, 'utf8'); const out = markDone(text, finished, new Date().toISOString()); writeFileSync(f + '.tmp', out); renameSync(f + '.tmp', f); for (const id of finished) answer.tasks[id].done = true } } catch {}
try { if (provenChanged) { mkdirSync(STATE, { recursive: true }); writeFileSync(provenFile, JSON.stringify([...sticky])) } } catch {}
try { answer.box = JSON.parse(readFileSync(DIR + '/cores.json', 'utf8')) } catch {}
console.log(JSON.stringify(answer))