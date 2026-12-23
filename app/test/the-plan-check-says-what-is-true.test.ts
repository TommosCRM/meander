import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, copyFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The plan check (check/the-plan-matches-the-record.js) end to end with a fake «gh»: the three lines that were stale on 17 Dec 2026.
// (a) 12:37 «top task has no builder» while one was alive; (b) «PR #N: the gates did not merge it … merge it now» for a PR whose merge
// the lead holds for a reason in the record; (c) «status running, but every PR is merged» for a task whose old PRs the record re-attached.
const CHECK = process.env.CHECK_FILE ?? join(import.meta.dir, "../../check/the-plan-matches-the-record.js");
const DAEMON = process.env.DAEMON_DIR ?? join(import.meta.dir, "../../daemon");
const FAKE_GH = `#!/usr/bin/env node
const a = process.argv.slice(2), out = (x) => { process.stdout.write(typeof x === "string" ? x : JSON.stringify(x)); process.exit(0); };
const OPEN = [20];
if (a[0] === "api" && a[1] === "graphql") {
  const q = a.find((x) => x.startsWith("query=")).slice(6), repo = {};
  for (const m of q.matchAll(/p([0-9]+):pullRequest\\(number:([0-9]+)\\)/g)) { const n = +m[2], open = OPEN.includes(n);
    repo["p" + m[1]] = { number: n, state: open ? "OPEN" : "MERGED", isDraft: false, mergedAt: open ? null : "2026-12-16T10:05:00Z", baseRefName: "main", mergeCommit: { oid: "m" + n }, commits: { nodes: [{ commit: { committedDate: "2026-12-16T10:00:00Z", messageHeadline: "x", checkSuites: { nodes: [{ checkRuns: { nodes: [{ name: "CI v2 required verdict", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-16T10:00:00Z" }, { name: "review", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-16T10:00:00Z" }, { name: "semantic-review", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-16T10:00:00Z" }] } }] } } }] } }; }
  out({ data: { repository: repo } });
}
if (a[0] === "api" && /pulls\\?state=open/.test(a[1])) out(OPEN.map((n) => ({ number: n, title: "held " + n, body: "Task: held", draft: false, updated_at: "2026-12-17T12:00:00Z", user: { login: "lead" }, head: { ref: "b" + n }, created_at: "2026-12-17T11:00:00Z" })));
if (a[0] === "api" && /pulls\\/[0-9]+$/.test(a[1])) { const n = +a[1].split("/").pop(); out(OPEN.includes(n) ? { state: "open", merged_at: null, updated_at: "2026-12-17T12:00:00Z" } : { state: "closed", merged_at: "2026-12-16T10:05:00Z", updated_at: "2026-12-16T10:05:00Z" }); }
if (a[0] === "run" && a[1] === "list") out([{ status: "completed", conclusion: "success", createdAt: "2026-12-16T11:00:00Z" }]);
if (a[0] === "api" && /issues\\/20\\/comments/.test(a[1])) out([{ body: "<!-- tommos-gates:merge-queue -->\\nThe gates did not merge it: it carries a migration; the session merges it." }]);
out("[]");
`;

test("the plan check prints no stale line: a live builder, a hold the record names, the PRs of an earlier run", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-check-"));
  const plan = join(dir, "plan"), state = join(dir, ".local/state/meander"), bin = join(dir, "bin"), agents = join(dir, "agents");
  for (const d of [plan, state, bin, join(agents, "s1", "subagents"), join(dir, "sess", "tasks"), join(dir, "inbox"), join(dir, "mail", "tommos-dev", "new")]) mkdirSync(d, { recursive: true });
  for (const f of readdirSync(DAEMON).filter((f) => f.endsWith(".mjs"))) copyFileSync(join(DAEMON, f), join(plan, f));
  const now = new Date().toISOString(), due = new Date(Date.now() + 3600e3).toISOString();
  const tasks = [
    { id: "top", status: "running", steps: [{ label: "Сборка", by: "builder" }], due, textAt: now },
    { id: "held", status: "running", prs: [20], steps: [{ label: "#20 слит", pr: 20, is: "merged" }], full: { why: "Слияние #20 делает сам лид после миграции", at: now }, due, textAt: now },
    { id: "night", status: "running", steps: [{ label: "Ночь 18 дек прошла", nightly: "2026-12-18" }], due, textAt: now },
  ];
  writeFileSync(join(plan, "tasks.json"), JSON.stringify(tasks));
  writeFileSync(join(plan, "yuri.json"), JSON.stringify({ approved: tasks.map((t) => t.id), paused: [] }));
  writeFileSync(join(plan, "cores.json"), JSON.stringify({ busy3: 10, turn: ["top"] }));
  // The PRs of the earlier night are merged and live: on main the check took them for this run's and said «every PR is merged».
  writeFileSync(join(state, "cache.json"), JSON.stringify({ at: Date.now() + 600000, migrations: {}, anc: { m30: true, m31: true } }));
  writeFileSync(join(state, "joined.json"), JSON.stringify({ night: [30, 31], held: [20] }));
  // A live builder of the top task: its brief names the task, its last spoken line is a tool call.
  writeFileSync(join(agents, "s1", "subagents", "a.jsonl"), JSON.stringify({ timestamp: now, message: { content: "task: top\\nbuild" } }) + "\n" + JSON.stringify({ type: "assistant", message: { stop_reason: "tool_use" } }) + "\n");
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, JSON.stringify({ planDir: plan, approvalsFile: "yuri.json", repo: "o/r", repoDir: dir, taskOutputs: join(dir, "sess", "tasks") + "/", stateDir: state, agentsDir: agents, mailDir: join(dir, "mail"), timeZone: "Europe/London" }));
  const r = Bun.spawnSync(["node", CHECK], { env: { ...process.env, HOME: dir, PATH: bin + ":" + process.env.PATH, MEANDER_CONFIG: cfg, TZ: "UTC" }, stdin: "ignore" });
  const said = r.stdout.toString();
  expect(said.length).toBeGreaterThan(0);
  expect(said).not.toContain("the top task has no builder");
  expect(said).not.toContain("PR #20: the gates did not merge it");
  expect(said).not.toContain("night: status running, but every PR is merged");
}, 60000);
