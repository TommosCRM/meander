import { expect, test } from "bun:test";
// @ts-expect-error plain module
import { joinPrs, ownSteps, agentTaskOf, scanBuilders, waitLine, holdsNag, markDone, projectDirsOf, allProven } from "../../daemon/record.mjs";
// @ts-expect-error plain module
import { proveSteps } from "../../daemon/steps.mjs";
import { ThePushRule, STILL_FOR_MS } from "../src/push-rule";

const T = [{ id: "meander-real-time", trees: ["/w/the-crm-wt/meander-live"] }, { id: "meander", trees: [] }, { id: "other", trees: [] }];
const pr = (n: number, o: object = {}) => ({ number: n, title: "", body: "", headRefName: "x", ...o });

// 1. A PR joins its task by itself.
test("a line «Task: <id>» in the body joins the PR to that task", () => {
  expect(joinPrs(T, [pr(7, { body: "Does a thing.\n\nTask: meander-real-time\n" })]).get("meander-real-time")).toEqual([7]);
});
test("the task id in the title joins it, and a longer id is not taken for a shorter one", () => {
  expect(joinPrs(T, [pr(8, { title: "other: fix" })]).get("other")).toEqual([8]);
  const j = joinPrs(T, [pr(9, { body: "Task: meander-real-time" })]);
  expect(j.get("meander")).toBeUndefined();
});
test("a branch named in a task's trees joins it", () => {
  expect(joinPrs(T, [pr(10, { headRefName: "meander-live" })]).get("meander-real-time")).toEqual([10]);
});
test("a PR that names two tasks only loosely joins neither; the explicit line wins", () => {
  expect(joinPrs(T, [pr(11, { body: "touches other and meander-real-time" })]).size).toBe(0);
  expect(joinPrs(T, [pr(12, { body: "touches other\nTask: meander-real-time" })]).get("meander-real-time")).toEqual([12]);
});
test("a joined PR adds the gates and the deploy to the steps it proves; closed ones add none", () => {
  const t = { id: "a", steps: [{ label: "build", by: "builder" }] };
  const s = ownSteps(t, [5], new Set());
  expect(s.map((x: any) => [x.pr ?? null, x.is ?? null])).toEqual([[null, null], [5, "check"], [5, "review"], [5, "live"]]);
  expect(ownSteps(t, [5], new Set([5])).length).toBe(1);
  expect(ownSteps({ id: "a", steps: [{ label: "x", pr: 5, is: "live" }] }, [5], new Set()).length).toBe(1);
});

// 2. «Ждёт» is computed from the first unproven step.
const run = (own: any[], by: any[], builder: number | null = null, status = "running") => {
  const m = new Map(by.map((p) => [p.n, p]));
  const { steps } = proveSteps({ own, by: m, ctx: { migrations: new Set(), ancestors: new Map(), mail: null }, sticky: new Set(), at: new Set(), status });
  return waitLine({ own, steps, by: m, builder, status });
};
test("a pr step waits for the gates and says their states", () => {
  const p = { n: 3, merged: false, live: false, draft: false, check: { status: "COMPLETED", conclusion: "SUCCESS" }, review: { status: "IN_PROGRESS" } };
  expect(run([{ label: "#3", pr: 3, is: "live" }], [p]).line).toBe("Ждёт: гейты по #3 (проверка: прошла, ревью: идёт)");
});
test("a migration step, Yuri's step and the front's step", () => {
  expect(run([{ label: "m", migration: "20261215090000" }], []).line).toBe("Ждёт: миграция 20261215090000");
  expect(run([{ label: "ответить", by: "yuri" }], []).line).toBe("Ждёт: Юрий (ответить)");
  // 17 Dec: the front's step is read from the record (its builder), never from the lead's hand words; with no worker it says why.
  expect(run([{ label: "макет", by: "front" }], []).line).toContain("Никто не работает");
});
test("the first UNPROVEN step decides, and only a running task has a line", () => {
  expect(run([{ label: "a", by: "yuri", done: true }, { label: "m", migration: "20261215090000" }], []).line).toBe("Ждёт: миграция 20261215090000");
  expect(run([{ label: "m", migration: "20261215090000" }], [], null, "new").line).toBe(null);
});
test("a hand-written «left» is not read: the line comes from the steps", () => {
  const own = ownSteps({ id: "a", left: ["Ждёт: старое"], prs: [4] }, [], new Set());
  const p = { n: 4, merged: false, live: false, draft: false, check: null, review: null };
  expect(run([own[0]], [p]).line).toContain("гейты по #4");
});

// 3. A builder is seen by its transcript.
test("the first line of a transcript names the task", () => {
  expect(agentTaskOf(JSON.stringify({ message: { content: "task: meander-real-time\nDo it." } }))).toBe("meander-real-time");
  expect(agentTaskOf(JSON.stringify({ message: { content: [{ type: "text", text: "task: abc-1\nx" }] } }))).toBe("abc-1");
  expect(agentTaskOf(JSON.stringify({ message: { content: "[Code Mode]\n  task: abc-2\n  text" } }))).toBe("abc-2");
  expect(agentTaskOf(JSON.stringify({ message: { content: "no task here" } }))).toBe(null);
});
test("a transcript written in the last 3 minutes means «Сборщик работает с HH:MM»; an old one does not", () => {
  const now = Date.parse("2026-12-15T18:10:00Z");
  const files: Record<string, { m: number; head: string }> = {
    "/s/a.jsonl": { m: now - 60_000, head: JSON.stringify({ timestamp: "2026-12-15T18:02:00.000Z", message: { content: "task: meander-real-time\nx" } }) },
    "/s/b.jsonl": { m: now - 600_000, head: JSON.stringify({ message: { content: "task: other\nx" } }) },
    "/s/c.jsonl": { m: now - 10_000, head: JSON.stringify({ message: { content: "task: not-a-task\nx" } }) },
  };
  const got = scanBuilders({ list: () => Object.keys(files), mtime: (p: string) => files[p].m, head: (p: string) => files[p].head }, now, ["meander-real-time", "other"]);
  expect([...got.keys()]).toEqual(["meander-real-time"]);
  expect(run([{ label: "build", by: "builder" }], [], got.get("meander-real-time")).line).toBe("Сборщик работает с 18:02");
  expect(run([{ label: "build", by: "builder" }], [], null).line).toContain("Никто не работает");
});

// 4. A task whose every step is proven becomes done.
test("markDone writes only the status of the finished tasks and keeps the rest", () => {
  const text = JSON.stringify([{ id: "a", status: "running", note: "n" }, { id: "b", status: "running" }], null, 1);
  const out = JSON.parse(markDone(text, ["a"], "2026-12-15T18:00:00.000Z"));
  expect(out[0]).toEqual({ id: "a", status: "done", note: "n", doneAt: "2026-12-15T18:00:00.000Z" });
  expect(out[1].status).toBe("running");
  expect(markDone(text, [], "x")).toBe(text);
});

// 5. The nags read the computed state.
test("no nag while the line says «Ждёт: …» or «Сборщик работает»", () => {
  expect(holdsNag("Ждёт: миграция 1")).toBe(true);
  expect(holdsNag("Сборщик работает с 18:02")).toBe(true);
  expect(holdsNag(null)).toBe(false);
});
test("the push «Стоит 4 ч» is not sent for a task whose computed line holds", () => {
  const task: any = { id: "a", title: "A", status: "running", prs: [], steps: [] };
  const mk = (nag: boolean) => ({ tasks: [task], words: { approved: ["a"], paused: [], started: [], checked: [], declined: [] }, live: { at: "", error: "", tasks: { a: { working: false, now: [], waits: [], steps: [], line: "Ждёт: миграция 1", nag } } }, conflicts: new Set<string>() });
  for (const nag of [false, true]) {
    const r = new ThePushRule();
    r.observe(mk(nag), 0);
    const out = r.observe(mk(nag), STILL_FOR_MS + 1);
    expect(!!out?.lines.some((l) => l.startsWith("Стоит 4 ч"))).toBe(nag);
  }
});


// ---- The record reopens a task, and the line is computed (Yura, 15 Dec 20:52) ----
// @ts-expect-error plain module
import * as R from "../../daemon/record.mjs";
const DONE = "2026-12-15T19:38:00.000Z";
const task: any = { id: "unum", status: "done", doneAt: DONE, note: "old" };
const ag = (id: string, start: string, mtime: string) => ({ id, start: Date.parse(start), mtime: Date.parse(mtime) });

test("a builder that began after doneAt reopens the task, with the time of the first one", () => {
  const why = R.reopenWhy(task, { agents: [ag("unum", "2026-12-15T19:58:00Z", "2026-12-15T20:40:00Z"), ag("unum", "2026-12-15T19:52:00Z", "2026-12-15T19:59:00Z"), ag("other", "2026-12-15T19:50:00Z", "2026-12-15T20:00:00Z")], prs: [] });
  expect(why).toEqual({ by: "builder", at: Date.parse("2026-12-15T19:52:00Z") });
  expect(R.reopenLine(why)).toBe("открыта снова: сборщик 19:52");
});
test("the builder that proved the last step and ended with it does not reopen it; one that goes on for minutes does", () => {
  expect(R.reopenWhy(task, { agents: [ag("unum", "2026-12-15T19:30:00Z", "2026-12-15T19:39:00Z")], prs: [] })).toBe(null);
  expect(R.reopenWhy(task, { agents: [ag("unum", "2026-12-15T19:30:00Z", "2026-12-15T19:45:00Z")], prs: [] })?.by).toBe("builder");
});
test("a PR with «Task: <id>» opened after doneAt reopens it; before doneAt, or only named loosely, does not", () => {
  const pr = (n: number, created: string, body: string) => ({ number: n, created: Date.parse(created), body });
  expect(R.reopenWhy(task, { agents: [], prs: [pr(3700, "2026-12-15T19:55:00Z", "x\nTask: unum\n")] })).toEqual({ by: "pr", at: Date.parse("2026-12-15T19:55:00Z"), pr: 3700 });
  expect(R.reopenLine({ by: "pr", at: 0, pr: 3700 })).toBe("открыта снова: PR #3700");
  expect(R.reopenWhy(task, { agents: [], prs: [pr(3627, "2026-12-15T19:05:56Z", "Task: unum")] })).toBe(null);
  expect(R.reopenWhy(task, { agents: [], prs: [pr(3701, "2026-12-15T19:55:00Z", "mentions unum only")] })).toBe(null);
  expect(R.reopenWhy({ id: "unum", status: "running" }, { agents: [ag("unum", "2026-12-15T19:58:00Z", "2026-12-15T20:40:00Z")], prs: [] })).toBe(null);
});
test("markReopened sets running, clears doneAt, puts the line first in the note and keeps the rest; a second reopening does not pile up", () => {
  const text = JSON.stringify([{ id: "unum", status: "done", doneAt: DONE, note: "old", asks: [] }, { id: "b", status: "done", doneAt: DONE }], null, 1);
  const out = JSON.parse(R.markReopened(text, [{ id: "unum", line: "открыта снова: сборщик 19:52" }]));
  expect(out[0]).toEqual({ id: "unum", status: "running", note: "открыта снова: сборщик 19:52. old", asks: [] });
  expect(out[1].status).toBe("done");
  const again = JSON.parse(R.markReopened(JSON.stringify([{ ...out[0], status: "done", doneAt: DONE }]), [{ id: "unum", line: "открыта снова: PR #3700" }]));
  expect(again[0].note).toBe("открыта снова: PR #3700. old");
});
test("a task is done again only when its PRs are merged and no builder works it", () => {
  const open = { n: 1, state: "OPEN" }, merged = { n: 2, state: "MERGED" };
  const status = "running";
  expect(R.mayClose({ steps: [{ done: true }], builder: null, ps: [merged], status })).toBe(true);
  expect(R.mayClose({ steps: [{ done: true }], builder: 5, ps: [merged], status })).toBe(false);
  expect(R.mayClose({ steps: [{ done: true }], builder: null, ps: [open], status })).toBe(false);
  expect(R.mayClose({ steps: [{ done: true }, { done: false }], builder: null, ps: [], status })).toBe(false);
});
test("a finished builder (last line end_turn) is no builder at once; one with no end is one for 3 minutes", () => {
  const now = Date.parse("2026-12-15T18:10:00Z");
  const head = JSON.stringify({ timestamp: "2026-12-15T18:02:00.000Z", message: { content: "task: a\nx" } });
  const mk = (tail: string) => ({ list: () => ["/s/a.jsonl"], mtime: () => now - 5000, head: () => head, tail: () => tail });
  expect(R.scanBuilders(mk('{"message":{"stop_reason":"end_turn"},"type":"assistant"}\n'), now, ["a"]).size).toBe(0);
  expect(R.scanBuilders(mk('{"message":{"stop_reason":"tool_use"},"type":"assistant"}\n'), now, ["a"]).size).toBe(1);
});
test("a hand «left» line is read only while younger than 2 hours; it stays in the file", () => {
  const t: any = { id: "a", left: ["Фронт: картинка тебе"], textAt: "2026-12-15T18:00:00Z" };
  const at = (h: number) => Date.parse("2026-12-15T18:00:00Z") + h * 3600e3;
  expect(R.ownSteps(t, [], new Set(), at(1)).map((s: any) => s.label)).toEqual(["Фронт: картинка тебе"]);
  expect(R.ownSteps(t, [], new Set(), at(3))).toEqual([]);
  expect(R.ownSteps({ ...t, textAt: undefined }, [], new Set(), at(0))).toEqual([]);
  expect(R.ownSteps({ ...t, leftAt: "2026-12-15T20:30:00Z" }, [], new Set(), at(3)).length).toBe(1);
  expect(R.handFresh(t, at(1.9))).toBe(true);
  expect(R.handFresh(t, at(2.1))).toBe(false);
});
test("with no fresh hand line the line is computed from the builder, the open PR's gates, then the asks", () => {
  const own = [{ label: "Фронт: макет", by: "front" }];
  const p = { n: 9, state: "OPEN", merged: false, draft: false, check: { status: "COMPLETED", conclusion: "SUCCESS" }, review: { status: "IN_PROGRESS" } };
  const go = (o: any) => waitLine({ own, steps: [{ done: false }], by: new Map(), status: "running", fresh: false, open: [], asks: [], builder: null, ...o });
  expect(go({}).line).toBe(null);
  expect(go({ asks: ["Какой цвет?"] }).line).toBe("Ждёт: Юрий (Какой цвет?)");
  // 23 Dec 2026: an ask that begins with another's name waits for that one, not for him.
  expect(go({ asks: ["Тойто: две правки цены"] }).line).toBe("Ждёт: Тойто — две правки цены");
  expect(go({ asks: ["Тойто: две правки цены", "Какой цвет?"] }).line).toBe("Ждёт: Юрий (Какой цвет?)");
  expect(go({ asks: ["q"], open: [p] }).line).toBe("Ждёт: гейты по #9 (проверка: прошла, ревью: идёт)");
  expect(go({ open: [{ ...p, review: { status: "COMPLETED", conclusion: "SUCCESS" } }] }).line).toBe("Ждёт: слияние #9");
  expect(go({ open: [p], builder: Date.parse("2026-12-15T18:02:00Z") }).line).toBe("Сборщик работает с 18:02");
  // The front's step says who works it from the record (17 Dec), not from a fresh hand line.
  expect(go({ steps: [{ done: false, worker: { live: { since: Date.parse("2026-12-15T18:05:00Z") } } }] }).line).toBe("Фронт работает с 18:05");
  expect(waitLine({ own: [{ label: "x", done: true }], steps: [{ done: true }], by: new Map(), status: "running", builder: Date.parse("2026-12-15T18:02:00Z") }).line).toBe("Сборщик работает с 18:02");
});

// ---- Marks move only for work that moves (Yura, 15 Dec 20:57) ----
test("a brief line «task: a, b» links the builder to both tasks; the first stays what agentTaskOf says", () => {
  const first = JSON.stringify({ timestamp: "2026-12-15T18:02:00.000Z", message: { content: "task: instagram, instagram-login\nx" } });
  expect(R.agentTasksOf(first)).toEqual(["instagram", "instagram-login"]);
  expect(R.agentTaskOf(first)).toBe("instagram");
  expect(R.agentTasksOf(JSON.stringify({ message: { content: "task: solo\nx, y" } }))).toEqual(["solo"]);
  const now = Date.parse("2026-12-15T18:10:00Z");
  const got = R.scanBuilders({ list: () => ["/s/a.jsonl"], mtime: () => now - 1000, head: () => first }, now, ["instagram-login", "other"]);
  expect([...got.keys()]).toEqual(["instagram-login"]);
  const since = R.agentsSince({ list: () => ["/s/a.jsonl"], mtime: () => now, head: () => first }, now - 5000, ["instagram", "instagram-login"]);
  expect(since.map((a: any) => a.id)).toEqual(["instagram", "instagram-login"]);
});
test("a task moves only while a builder is seen or a gate run of its open PR is running", () => {
  const gateRun = { n: 1, state: "OPEN", draft: false, check: { status: "IN_PROGRESS" }, review: null };
  expect(R.movingOf({ builder: 5, ps: [] })).toBe(true);
  expect(R.movingOf({ builder: null, ps: [gateRun] })).toBe(true);
  expect(R.movingOf({ builder: null, ps: [{ ...gateRun, draft: true }] })).toBe(false);
  expect(R.movingOf({ builder: null, ps: [{ ...gateRun, state: "MERGED" }] })).toBe(false);
  expect(R.movingOf({ builder: null, ps: [{ ...gateRun, check: { status: "COMPLETED" } }] })).toBe(false);
});
test("a task that does not move has no running step: the first step not done waits (still), or none", () => {
  const steps = () => [{ label: "a", done: true, runs: false }, { label: "b", done: false, runs: true }, { label: "c", done: false, runs: false }];
  expect(R.stillMarks(steps(), false, "wait").map((s: any) => [s.runs, !!s.waits])).toEqual([[false, false], [false, true], [false, false]]);
  expect(R.stillMarks(steps(), false, "idle").map((s: any) => [s.runs, !!s.waits])).toEqual([[false, false], [false, false], [false, false]]);
  expect(R.stillMarks(steps(), true, "builder").map((s: any) => s.runs)).toEqual([false, true, false]);
});
test("a step counts as done only when the record proves it; a hand «done» stays a claim, except Yuri's own", () => {
  const ctx = { migrations: new Set(), ancestors: new Map(), mail: null };
  const own = [{ label: "claim", done: true }, { label: "his", by: "yuri", done: true }, { label: "merged", pr: 3, is: "merged" }];
  const by = new Map([[3, { n: 3, merged: true, live: true, draft: false, check: null, review: null }]]);
  const { steps } = proveSteps({ own, by, ctx, sticky: new Set(), at: new Set(), status: "running" });
  expect(steps.map((s: any) => [s.done, !!s.unproven, !!s.hand])).toEqual([[false, true, true], [true, false, false], [true, false, false]]);
});

test("ownSteps: a task's PR of another repo is its own line; a word is not made a «#… на бою» step", () => {
  const withSteps = ownSteps({ id: "a", steps: [{ label: "x", done: true }], prs: [5, "tommos-site#389"] }, [], new Set(), Date.now(), "TommosCRM/tommos");
  expect(withSteps.map((s: any) => [s.label, s.pr ?? null])).toEqual([["x", null], ["tommos-site#389", "tommos-site#389"]]);
  const noSteps = ownSteps({ id: "a", prs: [5, "junk"] }, [], new Set(), Date.now(), "TommosCRM/tommos");
  expect(noSteps.map((s: any) => s.label)).toEqual(["#5 на бою", "junk"]);
  // A step that names its PR as «#5» counts as naming 5: the joined PR adds no second set.
  expect(ownSteps({ id: "a", steps: [{ label: "x", pr: "#5", is: "live" }] }, [5], new Set(), Date.now(), "TommosCRM/tommos").length).toBe(1);
});

test("projectDirsOf: the front's session (front/) and the worktrees beside the repo are read too, no other project", () => {
  const names = ["-home-claude-projects-the-crm", "-home-claude-projects-the-crm-front", "-home-claude-projects-the-crm-wt-fixer", "-home-claude-projects-meander", "-home-claude-projects-the-crmx"];
  expect(projectDirsOf(names, "-home-claude-projects-the-crm")).toEqual(["-home-claude-projects-the-crm", "-home-claude-projects-the-crm-front", "-home-claude-projects-the-crm-wt-fixer"]);
});

test("a line aside holds no task open and decides no «Ждёт»", () => {
  expect(allProven([{ done: true }, { done: false, aside: true }])).toBe(true);
  expect(allProven([{ done: false, aside: true }])).toBe(false);
  const own = [{ label: "x", pr: "tommos-site#389" }, { label: "#5", pr: "#5", is: "merged" }];
  const w = waitLine({ own, steps: [{ done: false, aside: true }, { done: false }], by: new Map([[5, { merged: false, check: null, review: null }]]), builder: null, status: "running" });
  expect(w.line).toContain("Ждёт: гейты по #5 ");
});

test("the brief is the first message of a person, not a service line before it (22 Dec: Claude Code 2.1.355)", () => {
  const service = JSON.stringify({ type: "attachment", timestamp: "2026-12-22T16:56:15Z", attachment: { type: "queued_command" } });
  const brief = JSON.stringify({ type: "user", timestamp: "2026-12-22T16:56:16Z", message: { role: "user", content: "[the harness]\n  task: solo\n  You are a builder." } });
  expect(R.agentTasksOf(R.briefLineOf(service + "\n" + brief + "\n" + service))).toEqual(["solo"]);
  expect(R.briefLineOf(brief + "\n" + service)).toBe(brief);
  expect(R.briefLineOf(service)).toBe(service);
  const seen = R.scanWorkers({ list: () => ["/s/subagents/agent-1.jsonl"], mtime: () => 1000, head: () => R.briefLineOf(service + "\n" + brief) }, 2000, ["solo"]);
  expect(seen.has("solo")).toBe(true);
});
