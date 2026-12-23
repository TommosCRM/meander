import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// plan-live.mjs end to end: a plan folder, a state folder and a fake «gh» on PATH that answers as GitHub does.
const PLAN_LIVE = join(import.meta.dir, "../../daemon/plan-live.mjs");
const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(a) + "\\n");
if (a[0] === "api" && a[1] === "graphql") {
  const q = a.find((x) => x.startsWith("query=")).slice(6);
  const asked = [...q.matchAll(/pullRequest\\(number:/g)].length;
  // GitHub refuses one query whose cost is too high (156 PRs were refused, 45 passed): the fake refuses more than 30.
  if (process.env.FAKE_GH_MODE === "ratelimit" || asked > 30) { process.stdout.write('{"errors":[{"type":"RATE_LIMIT","code":"graphql_rate_limit","message":"API rate limit already exceeded for user ID 1."}]}'); process.exit(1); }
  // GitHub refuses the whole query when one number is not a number.
  if (/number:(?![0-9]+\\))/.test(q)) { process.stdout.write('{"errors":[{"message":"Expected type \\'number\\', but it was malformed."}]}'); process.exit(1); }
  const missing = (process.env.FAKE_GH_MISSING || "").split(",").filter(Boolean);
  const repo = {}, errors = [];
  for (const m of q.matchAll(/p([0-9]+):pullRequest\\(number:([0-9]+)\\)/g)) {
    if (missing.includes(m[2])) { repo["p" + m[1]] = null; errors.push({ type: "NOT_FOUND", path: ["repository", "p" + m[1]], message: "Could not resolve to a PullRequest with the number of " + m[2] + "." }); continue; }
    const runs = [{ name: "CI v2 required verdict", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-16T10:00:00Z" }, { name: "review", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-16T10:00:00Z" }, { name: "semantic-review", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-16T10:00:00Z" }];
    const open = (process.env.FAKE_GH_OPEN || "").split(",").includes(m[2]);
    repo["p" + m[1]] = { number: +m[2], state: open ? "OPEN" : "MERGED", isDraft: false, mergedAt: open ? null : "2026-12-16T10:05:00Z", baseRefName: "main", mergeCommit: { oid: "m" + m[2] }, commits: { nodes: [{ commit: { checkSuites: { nodes: [{ checkRuns: { nodes: runs } }] } } }] } };
  }
  process.stdout.write(JSON.stringify(errors.length ? { data: { repository: repo }, errors } : { data: { repository: repo } }));
  process.exit(errors.length ? 1 : 0);
}
if (a[0] === "api" && /pulls\\?state=open/.test(a[1]) && process.env.FAKE_GH_OPEN_PR) { process.stdout.write(JSON.stringify([{ number: +process.env.FAKE_GH_OPEN_PR, title: "x", body: "Task: a", head: { ref: "x" } }])); process.exit(0); }
process.stdout.write("[]");
`;

function aPlan(tasks: object[], env: Record<string, string> = {}, stateFiles: Record<string, object> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "plan-live-"));
  const plan = join(dir, "plan"), state = join(dir, "state"), bin = join(dir, "bin"), agents = join(dir, "agents");
  for (const d of [plan, state, bin, agents, join(dir, "sess", "tasks")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(plan, "tasks.json"), JSON.stringify(tasks));
  writeFileSync(join(plan, "yuri.json"), JSON.stringify({ approved: tasks.map((t: any) => t.id) }));
  // A fresh cache: the slow reads are not started (they would ask production).
  writeFileSync(join(state, "cache.json"), JSON.stringify({ at: Date.now() + 600000, migrations: {}, anc: {} }));
  for (const [f, v] of Object.entries(stateFiles)) writeFileSync(join(state, f), JSON.stringify(v));
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, JSON.stringify({ planDir: plan, approvalsFile: "yuri.json", repo: "TommosCRM/tommos", repoDir: dir, taskOutputs: join(dir, "sess", "tasks") + "/", stateDir: state, agentsDir: agents }));
  const log = join(dir, "gh.log");
  const once = (more: Record<string, string> = {}) => {
    writeFileSync(log, "");
    const r = Bun.spawnSync(["node", PLAN_LIVE], { env: { ...process.env, PATH: bin + ":" + process.env.PATH, MEANDER_CONFIG: cfg, FAKE_GH_LOG: log, ...env, ...more }, stdin: "ignore" });
    const out = JSON.parse(r.stdout.toString());
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
    const count = (id: string) => { const s = out.tasks[id].steps as any[]; return { done: s.filter((x) => x.done).length, all: s.length, unread: s.filter((x) => x.unread).length, hand: s.filter((x) => x.hand).length }; };
    return { out, calls, count, gql: calls.filter((c) => c[1] === "graphql") };
  };
  return { ...once(), again: once, tasksNow: () => JSON.parse(readFileSync(join(plan, "tasks.json"), "utf8")) as any[] };
}

const TASKS = [
  { id: "a", status: "running", prs: [11], steps: [{ label: "#11 слит", pr: 11, is: "merged" }, { label: "#11 тесты", pr: 11, is: "check" }] },
  // The broken record: a PR of another repo and a word where a number stands.
  { id: "b", status: "running", prs: [12, "tommos-site#389", "junk"], steps: [{ label: "#12 слит", pr: 12, is: "merged" }] },
  // A step names a PR that is not in its task's list.
  { id: "c", status: "running", steps: [{ label: "#13 слит", pr: 13, is: "merged" }] },
  // A step marked done by hand with no proof, and a PR GitHub does not know.
  { id: "d", status: "running", steps: [{ label: "Разбор готов", done: true }, { label: "#14 слит", pr: 14, is: "merged" }] },
];

test("one wrong record never breaks the read of the others; what was not read is said and not counted", () => {
  const { out, calls, count } = aPlan(TASKS, { FAKE_GH_MISSING: "14" });
  expect(count("a")).toEqual({ done: 2, all: 2, unread: 0, hand: 0 });
  expect(count("c")).toEqual({ done: 1, all: 1, unread: 0, hand: 0 });
  const b = out.tasks.b.steps as any[];
  expect(count("b")).toMatchObject({ done: 1, unread: 2 });
  expect(b.find((s) => s.label.startsWith("tommos-site#389")).label).toContain("PR другого репозитория");
  expect(b.find((s) => s.label.startsWith("junk")).label).toContain("не номер PR");
  const d = out.tasks.d.steps as any[];
  expect(count("d")).toEqual({ done: 0, all: 2, unread: 1, hand: 1 });
  expect(d[0].label).toContain("отмечен рукой, без доказательства");
  expect(d[0].unread).toBe(false);
  expect(out.ok).toBe(false);
  expect(out.error).toContain("#14");
  expect(out.error).toContain("tommos-site#389");
  // One GraphQL read for all tasks, as before; the bad entries never reach it.
  const gql = calls.filter((c) => c[1] === "graphql");
  expect(gql.length).toBe(1);
  expect(gql[0].join(" ")).not.toContain("tommos-site");
  expect(gql[0].join(" ")).not.toContain("junk");
});

test("a whole read GitHub refused (rate limit) is said in the error line, and its steps are unread, not undone", () => {
  const { out, count } = aPlan(TASKS, { FAKE_GH_MODE: "ratelimit" });
  expect(out.ok).toBe(false);
  expect(out.error).toContain("API rate limit");
  expect(count("a")).toEqual({ done: 0, all: 2, unread: 2, hand: 0 });
  expect(count("c")).toEqual({ done: 0, all: 1, unread: 1, hand: 0 });
});

test("a plan with nothing wrong reads ok", () => {
  const { out, count } = aPlan([TASKS[0], TASKS[2]]);
  expect(out.ok).toBe(true);
  expect(out.error ?? "").toBe("");
  expect(count("a")).toEqual({ done: 2, all: 2, unread: 0, hand: 0 });
});

test("a merged PR is read once and kept; an open PR is asked each time; many PRs are asked in reads of at most 20", () => {
  const many = Array.from({ length: 45 }, (_, i) => 100 + i);
  // Each task keeps one step the record cannot prove, so the daemon does not close it between the two reads.
  const tasks = [{ id: "m", status: "running", prs: many, steps: [...many.map((n) => ({ label: "#" + n + " слит", pr: n, is: "merged" })), { label: "Сборка", by: "builder" }] }, { id: "o", status: "running", steps: [{ label: "#200 тесты", pr: 200, is: "check" }, { label: "Сборка", by: "builder" }] }];
  const first = aPlan(tasks, { FAKE_GH_OPEN: "200" });
  // One query of 46 PRs is refused by GitHub; in reads of 20 every PR is read.
  expect(first.gql.length).toBe(3);
  expect(first.gql.every((c) => (c.join(" ").match(/pullRequest\(/g) ?? []).length <= 20)).toBe(true);
  expect(first.count("m")).toEqual({ done: 45, all: 46, unread: 0, hand: 0 });
  expect(first.out.ok).toBe(true);
  // Next time only the open PR is asked.
  const second = first.again();
  expect(second.gql.length).toBe(1);
  expect((second.gql[0].join(" ").match(/pullRequest\(/g) ?? []).length).toBe(1);
  expect(second.count("m")).toEqual({ done: 45, all: 46, unread: 0, hand: 0 });
  expect(second.count("o")).toEqual({ done: 1, all: 2, unread: 0, hand: 0 });
});

test("a refused read with a newly joined PR still answers, and asks GitHub no more", () => {
  const { out, gql, count } = aPlan([TASKS[0]], { FAKE_GH_MODE: "ratelimit", FAKE_GH_OPEN_PR: "15" });
  expect(out.ok).toBe(false);
  expect(gql.length).toBe(1);
  expect(count("a")).toMatchObject({ done: 0, unread: 5 });
});

test("a task whose only open line is a PR of another repo is closed by the record", () => {
  const { tasksNow } = aPlan([TASKS[1]]);
  expect(tasksNow().find((t) => t.id === "b").status).toBe("done");
});

// 17 Dec 13:51: «products-live-search» (status «new», no step) was closed in 45 s by a PR the record had joined to it the day before;
// the-night-is-green carried the PRs of earlier nights. A run's proof is only what merged in that run, and only a running task closes.
test("a task that is not running never closes, and a PR merged before the task's run proves nothing in it", () => {
  const tasks = [{ id: "p", status: "new", steps: [] }, { id: "n", status: "running", steps: [{ label: "Ночь 18 дек прошла", nightly: "2026-12-18" }] }];
  const { out, tasksNow } = aPlan(tasks, {}, { "joined.json": { p: [3711], n: [3672] } });
  expect(tasksNow().find((t) => t.id === "p").status).toBe("new");
  expect(out.tasks.p.prs).toEqual([]);
  expect(tasksNow().find((t) => t.id === "n").status).toBe("running");
  expect((out.tasks.n.steps as any[]).some((s) => s.label.includes("#3672"))).toBe(false);
  expect(out.tasks.n.prs).toEqual([]);
});

test("a running task whose steps are proven is not closed while a question to Yura is open", () => {
  const { tasksNow } = aPlan([{ ...TASKS[0], asks: ["Какой цвет?"] }]);
  expect(tasksNow()[0].status).toBe("running");
});

test("a builder seen only by its output file has a line and does not stop the program (22 Dec: no start time, «Invalid time value»)", () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-live-seen-"));
  const outputs = join(dir, "out", "sess", "tasks") + "/";
  mkdirSync(outputs, { recursive: true });
  writeFileSync(join(outputs, "ab12.output"), "{}");
  const cfgOf = join(dir, "seen.json");
  const plan = join(dir, "plan"), state = join(dir, "state"), bin = join(dir, "bin"), agents = join(dir, "agents");
  for (const d of [plan, state, bin, agents]) mkdirSync(d, { recursive: true });
  writeFileSync(join(plan, "tasks.json"), JSON.stringify([{ id: "a", status: "running", agents: ["ab12"], prs: [], steps: [{ label: "Сборщик: PR", by: "builder" }] }]));
  writeFileSync(join(plan, "yuri.json"), JSON.stringify({ approved: ["a"] }));
  writeFileSync(join(state, "cache.json"), JSON.stringify({ at: Date.now() + 600000, migrations: {}, anc: {} }));
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(cfgOf, JSON.stringify({ planDir: plan, approvalsFile: "yuri.json", repo: "TommosCRM/tommos", repoDir: dir, taskOutputs: outputs, stateDir: state, agentsDir: agents }));
  const r = Bun.spawnSync(["node", PLAN_LIVE], { env: { ...process.env, PATH: bin + ":" + process.env.PATH, MEANDER_CONFIG: cfgOf, FAKE_GH_LOG: join(dir, "gh.log") }, stdin: "ignore" });
  expect(r.stderr.toString()).not.toContain("Invalid time value");
  expect(r.exitCode).toBe(0);
  expect(JSON.stringify(JSON.parse(r.stdout.toString()).tasks.a)).toContain("Сборщик работает");
});
