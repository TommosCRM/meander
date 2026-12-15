// What really runs now, for the pane «План Tommos». Read only: GitHub (GraphQL, the deploys), the builders' transcripts' age, the worktrees' newest file.
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync, readdirSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'
import { proveSteps, stepKey, readMigrations, readVersion, readAncestor, readMail, cached } from './steps.mjs'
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
const prs = [...new Set(live.flatMap(t => t.prs ?? []))]
const q = 'query{repository(owner:"' + OWNER + '",name:"' + NAME + '"){' + prs.map(n => 'p' + n + ':pullRequest(number:' + n + '){number state isDraft mergedAt baseRefName mergeCommit{oid} commits(last:1){nodes{commit{checkSuites(first:30){nodes{checkRuns(first:10){nodes{name status conclusion startedAt}}}}}}}}').join(' ') + '}}'
const [gq, dep] = await Promise.all([
  prs.length ? run('gh', ['api', 'graphql', '-f', 'query=' + q]) : null,
  run('gh', ['run', 'list', '--repo', C.repo, '--workflow', 'deploy.yml', '--limit', '12', '--json', 'status,conclusion,createdAt']),
])
const data = gq ? JSON.parse(gq).data?.repository ?? {} : {}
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
const ages = async t => {
  const out = []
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
// The record for the steps: one read of each kind for the whole plan, kept 60 s; a step the record proved before stays done.
const provenFile = joinPath(STATE, 'proven.json'), cacheFile = joinPath(STATE, 'cache.json')
const sticky = new Set(readJson(provenFile, []))
let provenChanged = false
const cache = readJson(cacheFile, {})
const nowMs = Date.now()
const allSteps = live.flatMap(t => ((t.steps ?? []).length ? t.steps : []).map(s => ({ t, s })))
const open = allSteps.filter(x => !sticky.has(stepKey(x.s)))
const versions = [...new Set(open.map(x => x.s.migration).filter(Boolean))].sort()
const needLive = open.some(x => x.s.pr && x.s.is === 'live') || live.some(t => !(t.steps ?? []).length && (t.prs ?? []).length)
const ctx = { migrations: versions.length ? await cached(cache, 'm:' + versions.join(','), nowMs, async () => { const r = await readMigrations(run, C.sqlRead, versions); return r && [...r] }).then(v => v && new Set(v)) : new Set(), ancestors: new Map(), mail: null }
if (open.some(x => x.s.mail)) ctx.mail = readMail({ exists: existsSync, list: readdirSync, mtime: p => statSync(p).mtimeMs, head: p => readFileSync(p, 'utf8').slice(0, 600) }, C.mailDir, C.leadSession)
if (needLive) {
  const deployed = await cached(cache, 'version', nowMs, () => readVersion(fetch, C.versionUrl ?? 'https://app.tommos.ai/api/version'))
  if (deployed) for (const p of prs.map(of)) {
    if (!p?.merged || !p.mergeOid) continue
    ctx.ancestors.set(p.mergeOid, await cached(cache, 'a:' + p.mergeOid + '>' + deployed, nowMs, () => readAncestor(run, C.repo, p.mergeOid, deployed)))
  }
}
const answer = { at: new Date().toISOString(), ok: !!gq || !prs.length, tasks: {} }
for (const t of live) {
  const ps = (t.prs ?? []).map(of).filter(Boolean)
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
  const own = (t.steps ?? []).length ? t.steps : [...(t.prs ?? []).map(n => ({ label: '#' + n + ' на бою', pr: n, is: 'live' })), ...(t.left ?? []).map(l => ({ label: l, by: 'builder' }))]
  const { steps, proved } = proveSteps({ own, by, ctx, sticky, at, status: t.status })
  for (const k of proved) { sticky.add(k); provenChanged = true }
  answer.tasks[t.id] = { working: now.length > 0, now, waits, steps }
}
try { mkdirSync(STATE, { recursive: true }); writeFileSync(cacheFile, JSON.stringify(Object.fromEntries(Object.entries(cache).filter(([, v]) => nowMs - v.at < 600000)))); if (provenChanged) writeFileSync(provenFile, JSON.stringify([...sticky])) } catch {}
try { answer.box = JSON.parse(readFileSync(DIR + '/cores.json', 'utf8')) } catch {}
console.log(JSON.stringify(answer))