// The slow reads for the steps, done apart from the pane: the database, production's commit, GitHub's compare. Run detached by plan-live.mjs; writes STATE/cache.json and exits.
// Ancestry that is true stays true, so a true answer is kept for good (key: the merge commit); a false one is asked again each time.
import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join as joinPath } from 'node:path'
import { stepKey, readMigrations, readVersion, readAncestor, prRef, nightlyByDate } from './steps.mjs'
import { ownSteps } from './record.mjs'
import { closeAsks, markAsksDone } from './asks.mjs'
const C = JSON.parse(readFileSync(process.env.MEANDER_CONFIG ?? joinPath(homedir(), '.config/meander/config.json'), 'utf8'))
const STATE = C.stateDir ?? joinPath(homedir(), '.local/state/meander')
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return d } }
const cacheFile = joinPath(STATE, 'cache.json'), lockFile = joinPath(STATE, 'refresh.lock')
const run = (cmd, args) => new Promise(ok => execFile(cmd, args, { timeout: 20000, maxBuffer: 4e6 }, (e, out) => ok(e && !out ? null : out)))
try {
  mkdirSync(STATE, { recursive: true })
  writeFileSync(lockFile, String(Date.now()))
  const tasks = readJson(C.planDir + '/tasks.json', [])
  const approved = readJson(C.planDir + '/' + C.approvalsFile, {}).approved ?? []
  const sticky = new Set(readJson(joinPath(STATE, 'proven.json'), []))
  const old = readJson(cacheFile, {})
  const live = tasks.filter(t => approved.includes(t.id) && t.status !== 'done')
  const joined = readJson(joinPath(STATE, 'joined.json'), {})
  // Only numbers of this repo reach the query (prRef): one wrong entry never breaks the read of the others.
  const prs = [...new Set(live.flatMap(t => [...(t.prs ?? []), ...(joined[t.id] ?? []), ...(t.steps ?? []).map(s => s.pr).filter(x => x != null)]).map(x => prRef(x, C.repo).n).filter(Boolean))]
  const open = live.flatMap(t => ownSteps(t, joined[t.id], new Set(), Date.now(), C.repo)).filter(s => !sticky.has(stepKey(s)))
  const versions = [...new Set(open.map(s => s.migration).filter(Boolean))].sort()
  const needLive = open.some(s => s.pr && s.is === 'live')
  const next = { at: Date.now(), migrations: { ...(old.migrations ?? {}) }, deployed: old.deployed ?? null, anc: { ...(old.anc ?? {}) }, ...(old.nightly ? { nightly: old.nightly } : {}) }
  const jobs = []
  // The nightly runs by their date (REST: its own rate bucket). A failed read keeps what was read before; with nothing read, a step that waits for a night stays unread.
  if (open.some(s => s.nightly)) jobs.push((async () => {
    const out = await run('gh', ['run', 'list', '--repo', C.repo, '--workflow', C.nightlyWorkflow ?? 'nightly.yml', '--limit', '20', '--json', 'createdAt,status,conclusion,event'])
    let runs = null; try { runs = JSON.parse(out) } catch {}
    if (Array.isArray(runs)) next.nightly = nightlyByDate(runs, C.timeZone ?? 'Europe/London')
  })())
  if (versions.length) jobs.push((async () => {
    const todo = versions.filter(v => next.migrations[v] !== true)
    if (!todo.length) return
    const got = await readMigrations(run, C.sqlRead, todo)
    if (got) for (const v of todo) next.migrations[v] = got.has(v)
  })())
  if (needLive && prs.length) jobs.push((async () => {
    const deployed = await readVersion(fetch, C.versionUrl ?? 'https://app.tommos.ai/api/version')
    if (deployed) next.deployed = deployed
    if (!next.deployed) return
    // The merge commits come from the merged PRs plan-live.mjs keeps (merged-prs.json): no read of GitHub here.
    const kept = readJson(joinPath(STATE, 'merged-prs.json'), {})
    const repo = Object.fromEntries(prs.filter(n => kept[n]).map(n => [n, kept[n]]))
    // One compare per distinct merge commit; a commit already proved an ancestor is never asked again.
    const oids = [...new Set(Object.values(repo).map(p => p?.mergeCommit?.oid).filter(Boolean))].filter(o => next.anc[o] !== true)
    let i = 0
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (i < oids.length) {
        const o = oids[i++]
        const r = await readAncestor(run, C.repo, o, next.deployed)
        if (r === true) next.anc[o] = true
        else if (r === false) next.anc[o + '>' + next.deployed] = false
      }
    }))
  })())
  // Asks close by their proof (the lead no longer empties them): each proof is read at most once a minute, read-only.
  jobs.push((async () => {
    const seenFile = joinPath(STATE, 'asks-seen.json')
    const rd = {
      sql: sql => C.sqlRead ? (() => { const [cmd, ...args] = C.sqlRead.split(/\s+/); return run(cmd, [...args, sql]) })() : null,
      http: async url => { try { return (await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000) })).status } catch { return null } },
      pr: async n => {
        const j = await run('gh', ['api', 'repos/' + C.repo + '/pulls/' + n, '--jq', '{merged: .merged, sha: .merge_commit_sha}'])
        let p; try { p = JSON.parse(j) } catch { return null }
        if (!p.merged) return { merged: false, live: false }
        const dep = await readVersion(fetch, C.versionUrl ?? 'https://app.tommos.ai/api/version')
        return { merged: true, live: dep && p.sha ? (await readAncestor(run, C.repo, p.sha, dep)) === true : false }
      },
    }
    const { done, seen } = await closeAsks(readJson(C.planDir + '/tasks.json', []), readJson(seenFile, {}), Date.now(), rd)
    writeFileSync(seenFile, JSON.stringify(seen))
    if (done.length) {
      const f = C.planDir + '/tasks.json', text = readFileSync(f, 'utf8'), out = markAsksDone(text, done, new Date().toISOString())
      if (out !== text) { writeFileSync(f + '.tmp', out); renameSync(f + '.tmp', f) }
    }
  })())
  await Promise.all(jobs)
  writeFileSync(cacheFile + '.tmp', JSON.stringify(next))
  renameSync(cacheFile + '.tmp', cacheFile)
} catch {}
try { unlinkSync(lockFile) } catch {}
