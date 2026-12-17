import { expect, test, describe } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain module
import * as S from "../../daemon/steps.mjs";
// @ts-expect-error plain module
import * as R from "../../daemon/record.mjs";
// @ts-expect-error plain module
import * as Pz from "../../daemon/the-pause.mjs";
// @ts-expect-error plain module
import * as Rules from "../../check/the-meander-rules.mjs";
const { proveSteps, hasCondition, readMigrations, nightlyByDate } = S as any;
const { ownerOf, pickToPause, briefPathsOf, looseProcs, holdsABoxLock } = Pz as any;
const { digest } = Rules as any;

// Meander is true by itself (Yura, 17 Dec 2026 11:32 and 13:47): one test per defect of that day, each failed before its fix.
const NOW = Date.parse("2026-12-17T13:00:00Z");
const go = (own: object[], o: any = {}) =>
  proveSteps({ own, by: new Map((o.prs ?? []).map((p: any) => [p.n, p])), ctx: { migrations: new Set(), ancestors: new Map(), mail: null, ...o.ctx }, sticky: o.sticky ?? new Set(), at: new Set(o.at ?? []), status: o.status ?? "running", workers: o.workers, judged: o.judged });
const line = (own: object[], o: any = {}) => {
  const { steps } = go(own, o);
  return R.waitLine({ own, steps, by: new Map(), builder: o.workers?.builder ?? null, status: o.status ?? "running", open: [], asks: [] });
};

describe("1. live work is computed from the record, never «?»", () => {
  const W = (o: object = {}) => ({ task: "a", builder: null, front: null, open: [], seen: {}, prs: [], ...o });
  test("a builder step with a live builder runs, and the line says so", () => {
    const own = [{ label: "Сборка", by: "builder" }];
    const s = go(own, { workers: W({ builder: Date.parse("2026-12-17T12:02:00Z") }) }).steps[0];
    expect(s).toMatchObject({ unproven: false, done: false, runs: true });
    expect(line(own, { workers: W({ builder: Date.parse("2026-12-17T12:02:00Z") }) }).line).toBe("Сборщик работает с 12:02");
  });
  test("a builder step with nobody on it waits with its reason, never unproven", () => {
    const own = [{ label: "Сборка", by: "builder" }];
    const s = go(own, { workers: W() }).steps[0];
    expect(s).toMatchObject({ unproven: false, done: false, waits: true, runs: false });
    const l = line(own, { workers: W() });
    expect(l.line).toContain("Никто не работает");
    expect(l.line).toContain("task: a");
    expect(R.holdsNag(l.line)).toBe(false);
  });
  test("a front step is live only by the front's own builder or its folder", () => {
    const own = [{ label: "Экран", by: "front" }];
    expect(go(own, { workers: W({ builder: NOW }) }).steps[0].runs).toBe(false);
    expect(line(own, { workers: W({ front: Date.parse("2026-12-17T12:10:00Z") }) }).line).toBe("Фронт работает с 12:10");
    expect(R.holdsNag("Фронт работает с 12:10")).toBe(true);
  });
  test("a peer's step (toyto) is live while a PR of the task is open", () => {
    const own = [{ label: "Доставка", by: "toyto" }];
    expect(go(own, { workers: W({ open: [3689] }) }).steps[0]).toMatchObject({ unproven: false, runs: true });
    expect(line(own, { workers: W({ open: [3689] }) }).line).toBe("Ждёт: toyto (PR #3689)");
    expect(line(own, { workers: W() }).line).toContain("toyto");
    expect(go(own, { workers: W() }).steps[0].unproven).toBe(false);
  });
  test("a builder step is done when its builder stopped and a PR of the task has a commit after it began", () => {
    const own = [{ label: "Сборка", by: "builder" }];
    const seen = { "Сборка": { at: Date.parse("2026-12-17T11:00:00Z") } };
    expect(go(own, { workers: W({ seen, prs: [{ n: 9, merged: false, lastAt: Date.parse("2026-12-17T11:30:00Z") }] }) }).steps[0].done).toBe(true);
    expect(go(own, { workers: W({ seen, prs: [{ n: 9, merged: true, lastAt: Date.parse("2026-12-16T11:30:00Z") }] }) }).steps[0].done).toBe(false);
  });
  test("a peer's step is done when the PRs it worked are merged", () => {
    const own = [{ label: "Доставка", by: "toyto" }];
    expect(go(own, { workers: W({ seen: { "Доставка": { at: 1, prs: [3689] } }, prs: [{ n: 3689, merged: true }] }) }).steps[0].done).toBe(true);
  });
  test("a worker's proof is per step: another step of the same worker is not proven by it, and none goes to proven.json", () => {
    const own = [{ label: "Сборка", by: "builder" }, { label: "Правка после ревью", by: "builder" }];
    const r = go(own, { workers: W({ seen: { "Сборка": { at: Date.parse("2026-12-17T11:00:00Z") } }, prs: [{ n: 9, merged: false, lastAt: Date.parse("2026-12-17T11:30:00Z") }] }) });
    expect(r.steps.map((s: any) => s.done)).toEqual([true, false]);
    expect(r.proved).toEqual([]);
    // A key some other task proved before proves nothing of a worker's step.
    const key = S.stepKey(own[0]);
    expect(go(own, { sticky: new Set([key]), workers: W() }).steps[0].done).toBe(false);
  });
  test("worker steps have a condition; the lead's own bare step has none", () => {
    expect(hasCondition({ label: "x", by: "builder" })).toBe(true);
    expect(hasCondition({ label: "x", by: "toyto" })).toBe(true);
    expect(hasCondition({ label: "x", by: "lead" })).toBe(false);
  });
  test("the transcripts tell the lead's builders from the front's", () => {
    const first = JSON.stringify({ timestamp: "2026-12-17T12:00:00Z", message: { content: "task: a" } });
    const files: Record<string, string> = { "/p/-home-x-the-crm/s/subagents/1.jsonl": first, "/p/-home-x-the-crm-front/s/subagents/2.jsonl": first };
    const got = R.scanWorkers({ list: () => Object.keys(files), mtime: () => NOW - 1000, head: (p: string) => files[p], tail: () => '{"type":"assistant","message":{"stop_reason":"tool_use"}}' }, NOW, ["a"], { kindOf: (p: string) => (p.includes("-front/") ? "front" : "builder") });
    expect([...got.get("a").kinds].sort()).toEqual(["builder", "front"]);
  });
});

describe("2. a task closes only when the record says every part is over", () => {
  const all = [{ done: true }];
  test("a task that is not running never closes by itself (products-live-search, «new», 13:51)", () => {
    expect(R.mayClose({ steps: all, builder: null, ps: [], status: "new" })).toBe(false);
    expect(R.mayClose({ steps: all, builder: null, ps: [], status: "running" })).toBe(true);
  });
  test("a task with work seen now (a tree, a heavy process), on Hold, or with an open ask does not close", () => {
    expect(R.mayClose({ steps: all, builder: null, ps: [], status: "running", working: true })).toBe(false);
    expect(R.mayClose({ steps: all, builder: null, ps: [], status: "running", paused: true })).toBe(false);
    expect(R.mayClose({ steps: all, builder: null, ps: [], status: "running", asks: ["Ответь"] })).toBe(false);
  });
  test("a builder silent for minutes inside a long tool call is still a builder; one that ended is none", () => {
    const first = JSON.stringify({ timestamp: "2026-12-17T12:00:00Z", message: { content: "task: a" } });
    const mk = (tail: string, age: number) => ({ list: () => ["/s/a.jsonl"], mtime: () => NOW - age, head: () => first, tail: () => tail });
    const pending = '{"type":"assistant","message":{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"t1"}]}}\n{"type":"data-flow-records","records":[]}\n';
    expect(R.scanBuilders(mk(pending, 10 * 60000), NOW, ["a"]).size).toBe(1);
    expect(R.scanBuilders(mk(pending, 40 * 60000), NOW, ["a"]).size).toBe(0);
    const ended = '{"type":"assistant","message":{"stop_reason":"end_turn"}}\n{"type":"data-flow-records","records":[]}\n';
    expect(R.scanBuilders(mk(ended, 1000), NOW, ["a"]).size).toBe(0);
  });
  test("a PR joined in an earlier run (merged before this run began) proves nothing now", () => {
    const of = (n: number) => ({ 3711: { merged: true, mergedAt: "2026-12-16T19:26:16Z" }, 3750: { merged: true, mergedAt: "2026-12-17T13:40:00Z" }, 3760: { merged: false } } as any)[n];
    expect(R.currentJoined([3711, 3750, 3760], of, Date.parse("2026-12-17T13:00:00Z"))).toEqual([3750, 3760]);
    // A task that never ran has no run: only its open PRs stand.
    expect(R.currentJoined([3711, 3750, 3760], of, Infinity)).toEqual([3760]);
  });
  test("a run begins when the daemon first sees the task running, and ends when it is done", () => {
    const r = R.runSince({ b: 5, c: 7 }, [{ id: "a", status: "running" }, { id: "b", status: "done" }, { id: "c", status: "running" }], NOW);
    expect(r.runs).toEqual({ a: NOW, c: 7 });
    expect(r.changed).toBe(true);
  });
  test("a failed read of the database is never «applied» and never «not applied»: it is unread", async () => {
    expect(await readMigrations(async () => null, "sql", ["20261230220000"])).toBe(null);
    expect(await readMigrations(async () => "psql: error: connection to server failed: server version unknown", "sql", ["20261230220000"])).toBe(null);
    expect(await readMigrations(async () => "version\n(0 rows)\n", "sql", ["20261230220000"])).toEqual(new Set());
    expect(await readMigrations(async () => "version\n20261230220000\n(1 row)\n", "sql", ["20261230220000"])).toEqual(new Set(["20261230220000"]));
  });
});

describe("2b. the lead's merge script writes no «done»", () => {
  test("plan-on-merge leaves a task with an open migration step running", () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-on-merge-"));
    mkdirSync(join(dir, "plan"));
    writeFileSync(join(dir, "plan", "tasks.json"), JSON.stringify([{ id: "s", status: "running", prs: [5], left: [], asks: [], steps: [{ label: "#5 слит", pr: 5, is: "merged" }, { label: "Миграция", migration: "20261230220000" }] }]));
    writeFileSync(join(dir, "config.json"), JSON.stringify({ planDir: join(dir, "plan"), repo: "o/r", alarmFile: join(dir, "alarm.txt"), timeZone: "Europe/London" }));
    const r = Bun.spawnSync(["node", join(import.meta.dir, "../../check/plan-on-merge.js"), "5"], { env: { ...process.env, MEANDER_CONFIG: join(dir, "config.json") }, stdin: "ignore" });
    expect(r.exitCode).toBe(0);
    const t = JSON.parse(readFileSync(join(dir, "plan", "tasks.json"), "utf8"))[0];
    expect(t.status).toBe("running");
    expect(t.doneAt).toBeUndefined();
    expect(t.note).toContain("#5 на бою с");
  });
});

describe("3. the nightly run is a condition of the record", () => {
  const own = [{ label: "Ночной прогон 18 дек прошёл", nightly: "2026-12-18" }];
  test("passed, failed, not yet, not read", () => {
    expect(hasCondition(own[0])).toBe(true);
    expect(go(own, { ctx: { nightly: (d: string) => ({ "2026-12-18": "success" } as any)[d] ?? "none" } }).steps[0].done).toBe(true);
    const red = go(own, { ctx: { nightly: () => "failure" } }).steps[0];
    expect(red).toMatchObject({ done: false, red: true });
    expect(red.label).toContain("красный");
    expect(go(own, { ctx: { nightly: () => "none" } }).steps[0]).toMatchObject({ done: false, unread: false, unproven: false });
    expect(line(own, { ctx: { nightly: () => "none" } }).line).toBe("Ждёт: ночной прогон 2026-12-18");
    expect(go(own, { ctx: { nightly: null } }).steps[0]).toMatchObject({ done: false, unread: true });
  });
  test("the runs of the nightly workflow by their London date; the newest of a date stands", () => {
    const runs = [
      { createdAt: "2026-12-18T02:34:43Z", status: "completed", conclusion: "success", event: "schedule" },
      { createdAt: "2026-12-17T17:25:14Z", status: "completed", conclusion: "cancelled", event: "workflow_dispatch" },
      { createdAt: "2026-12-17T02:34:43Z", status: "completed", conclusion: "failure", event: "schedule" },
      { createdAt: "2026-12-16T02:34:43Z", status: "in_progress", conclusion: null, event: "schedule" },
      { createdAt: "2026-12-15T17:25:14Z", status: "completed", conclusion: "success", event: "workflow_dispatch" },
    ];
    // The scheduled run of a date stands; a run by hand that day stands only when there is no scheduled one.
    expect(nightlyByDate(runs, "Europe/London")).toEqual({ "2026-12-18": "success", "2026-12-17": "failure", "2026-12-16": "in_progress", "2026-12-15": "success" });
  });
});

describe("4. the CPU guard pauses the lowest first and names what has no task", () => {
  const x = (id: string, i: number) => ({ t: { id }, i, ps: [{ pid: i + 1 }] });
  test("no-task first, then the lowest task; task one never (13:45: settings paused while a lower task went on)", () => {
    const running = [x("one", 0), x("settings-one-home", 3), x("microsoft-sign-in-holds", 5), x("no-task", 999)];
    expect(pickToPause({ running, stopped: [], cpuOf: () => 100 })?.t.id).toBe("no-task");
    expect(pickToPause({ running, stopped: [{ task: "no-task" }], cpuOf: () => 100 })?.t.id).toBe("microsoft-sign-in-holds");
    expect(pickToPause({ running: [x("one", 0)], stopped: [], cpuOf: () => 100 })).toBe(null);
    // A task that takes less than half a core frees nothing: the next one up is taken.
    expect(pickToPause({ running, stopped: [], cpuOf: (r: any) => (r.t.id === "no-task" ? 10 : 100) })?.t.id).toBe("microsoft-sign-in-holds");
    // A group that holds the box's gate lock or the review's mirror lock is never frozen: every session waits on it.
    expect(pickToPause({ running, stopped: [], cpuOf: () => 100, lockedOf: (r: any) => r.t.id === "no-task" })?.t.id).toBe("microsoft-sign-in-holds");
    expect(holdsABoxLock(["/home/u/.cache/the-crm/the-full-gate.lock", "pipe:[1]"])).toBe(true);
    expect(holdsABoxLock(["/var/tmp/x/state/mirror.lock"])).toBe(true);
    expect(holdsABoxLock(["/dev/null", "socket:[2]"])).toBe(false);
  });
  test("a process belongs to the task of its worktree, of its builder's brief, or of the PR its script names", () => {
    const where = { tasks: [{ id: "s", dirs: ["/w/wt-settings"] }], dirs: { "/w/wt-ms": "ms" }, prs: { 3750: "subject" }, branches: { "a-branch": "b" }, worktrees: new Map([["a-branch", "/w/wt-b"]]) };
    expect(ownerOf({ cwd: "/w/wt-settings/apps/crm", chain: [] }, where)).toBe("s");
    expect(ownerOf({ cwd: "/w/wt-ms/apps/crm", chain: [] }, where)).toBe("ms");
    expect(ownerOf({ cwd: "/w/wt-b", chain: [] }, where)).toBe("b");
    expect(ownerOf({ cwd: "/w/the-crm", chain: ["vitest run", "bash /s/merge-with-the-lock.sh 3750 abcdef"] }, where)).toBe("subject");
    expect(ownerOf({ cwd: "/w/the-crm", chain: ["scripts/merge 3750"] }, where)).toBe("subject");
    // A review's sandbox runs under the worktree's review-before-push; a worktree named «wt-<id>» is that task's.
    expect(ownerOf({ cwd: "/var/tmp/review/sandbox", cwds: ["/var/tmp/review", "/w/wt-settings"], chain: [] }, where)).toBe("s");
    expect(ownerOf({ cwd: "/w/wt-ms-2/x", cwds: [], chain: [] }, { ...where, tasks: [...where.tasks, { id: "ms-2", dirs: [] }] })).toBe("ms-2");
    expect(ownerOf({ cwd: "/w/the-crm", chain: ["bash -c source /x/snapshot-bash-1797383681337-pp.sh", "timeout 300 vitest"] }, where)).toBe(null);
  });
  test("a builder's brief names its worktree", () => {
    const first = JSON.stringify({ message: { content: "task: ms\nWork in /home/claude/projects/wt-ms only; never /home/claude/projects/the-crm itself." } });
    expect(briefPathsOf(first, "/home/claude/projects/the-crm")).toEqual(["/home/claude/projects/wt-ms"]);
  });
  test("cores.json names each process with no task: its command and folder", () => {
    expect(looseProcs([{ pid: 7, cwd: "/w/the-crm/front", cmd: "chrome-headless-shell --type=renderer" }])).toEqual([{ pid: 7, cwd: "/w/the-crm/front", cmd: "chrome-headless-shell --type=renderer" }]);
  });
});

describe("5. the plan check says only what is true now", () => {
  test("a PR whose merge the lead holds for a reason in the record is no «merge it now»", () => {
    const task = { id: "s", steps: [{ label: "#3750 слит", pr: 3750, is: "merged" }, { label: "Миграция", migration: "20261230220000" }] };
    // A migration is applied after its merge: an unapplied one alone is no reason to hold the merge.
    expect(R.heldWhy({ n: 3750, task, liveSteps: [{ done: false }, { done: false }], procs: [], now: NOW })).toBe(null);
    expect(R.heldWhy({ n: 3750, task: { id: "s", steps: [] }, liveSteps: [], procs: ["bash merge-with-the-lock.sh 3750 abc"], now: NOW })).toContain("merge-with-the-lock");
    const full = { why: "Слияние #3750 и миграцию делает сам лид", at: new Date(NOW - 60000).toISOString() };
    expect(R.heldWhy({ n: 3750, task: { id: "s", steps: [], full }, liveSteps: [], procs: [], now: NOW })).toContain("#3750");
    expect(R.heldWhy({ n: 3750, task: { id: "s", steps: [] }, liveSteps: [], procs: [], now: NOW })).toBe(null);
  });
  test("a task is worked when the record sees a builder, a gate run or the front: the top task has a builder then", () => {
    expect(R.workedNow({ working: true, nag: true })).toBe(true);
    expect(R.workedNow({ working: false, nag: false, line: "Сборщик работает с 12:37" })).toBe(true);
    expect(R.workedNow({ working: false, nag: true, line: "" })).toBe(false);
    expect(R.workedNow(undefined)).toBe(false);
  });
});

describe("6. after a compaction the lead gets the rules of Meander back", () => {
  test("a digest of at most 40 lines with each rule and the last order", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-"));
    const names = ["feedback_meander_updates_itself", "feedback_two_tasks_at_once", "feedback_a_builder_works_only_the_top_task", "feedback_an_ask_waits_for_its_precondition", "feedback_a_task_that_waits_for_his_check_is_done"];
    for (const n of names) writeFileSync(join(dir, n + ".md"), "---\nname: " + n + "\ndescription: \"the rule of " + n + "\"\n---\n\nBody.\n\n**Why:** a story.\n\n**How to apply:** do " + n + ".\n" + (n.includes("meander") ? "\n**17 Dec again:** words. THE RULE: Meander is true at every minute.\n" : ""));
    const out = digest(dir);
    const lines = out.trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(40);
    for (const n of names) { expect(out).toContain("the rule of " + n); expect(out).toContain("do " + n + "."); }
    expect(out).toContain("THE RULE: Meander is true at every minute.");
    expect(out).not.toContain("a story");
    expect(lines[lines.length - 1]).toBe("Read plan-live now and fix every unproven line before the first report.");
  });
});

describe("7. a finished step of a task that is not running is not news", () => {
  test("a hand «done» on a task on Hold is drawn done, with no «рукой»; on a running task it stays a claim", () => {
    const own = [{ label: "Разбор готов", done: true }];
    const held = go(own, { status: "blocked", judged: false }).steps[0];
    expect(held).toMatchObject({ done: true, hand: false, unproven: false });
    expect(held.label).toBe("Разбор готов");
    expect(go(own, { status: "running" }).steps[0]).toMatchObject({ done: false, hand: true });
  });
});
