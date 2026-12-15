// What really runs now, for the pane «План Tommos». Read only: GitHub (GraphQL, the deploys), the builders' transcripts' age, the worktrees' newest file.
import { execFile } from 'node:child_process'
import { readFileSync, statSync, existsSync, readdirSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'
// The settings of this box: ~/.config/meander/config.json (or MEANDER_CONFIG), as meander.config.example.json shows.
const C = JSON.parse(readFileSync(process.env.MEANDER_CONFIG ?? joinPath(homedir(), '.config/meander/config.json'), 'utf8'))
const [OWNER, NAME] = C.repo.split('/')
const DIR = C.planDir, T = C.taskOutputs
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
  return { n, state: p.state, draft: p.isDraft, base: p.baseRefName, merged: p.state === 'MERGED', mergedAt: p.mergedAt, live: isLive, check: last('check'), review: last('review') }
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
  const steps = own.map(s => {
    const p = s.pr ? by.get(s.pr) : null
    // A step of hands: the builder's (one at a time, the first undone one) or the designer's.
    if (!p) return { label: s.label, done: !!s.done, runs: !s.done && s.by === 'front' && at.has('фронт'), by: s.by, red: false }
    const done = p.live || (s.is === 'merged' && p.merged) || (p.merged && s.is !== 'live') || (s.is === 'check' && p.check?.conclusion === 'SUCCESS') || (s.is === 'review' && p.review?.conclusion === 'SUCCESS') || (s.is === 'open' && true)
    const runs = !done && !p.draft && ((s.is === 'check' && p.check?.status === 'IN_PROGRESS') || (s.is === 'review' && p.review?.status === 'IN_PROGRESS') || (s.is === 'live' && (p.merged || p.check?.status === 'IN_PROGRESS' || p.review?.status === 'IN_PROGRESS')))
    const failed = !done && !p.draft && (((s.is === 'check' || s.is === 'live') && p.check?.conclusion === 'FAILURE') || ((s.is === 'review' || s.is === 'live') && p.review?.conclusion === 'FAILURE'))
    return { label: s.label + (failed ? (at.has('сборщик') ? ': красные, чинится' : ': красные') : ''), done, runs: runs || (failed && at.has('сборщик')), red: failed, by: null }
  })
  if (at.has('сборщик') && !steps.some(s => s.red)) { const own = steps.find(s => s.by === 'builder' && !s.done); if (own) own.runs = true }
  answer.tasks[t.id] = { working: now.length > 0, now, waits, steps }
}
try { answer.box = JSON.parse(readFileSync(DIR + '/cores.json', 'utf8')) } catch {}
console.log(JSON.stringify(answer))