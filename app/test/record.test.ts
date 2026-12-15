import { expect, test } from "bun:test";
// @ts-expect-error plain module
import { joinPrs, ownSteps, agentTaskOf, scanBuilders, waitLine, holdsNag, markDone } from "../../daemon/record.mjs";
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
  expect(run([{ label: "макет", by: "front" }], []).line).toBe("Фронт: макет");
  expect(run([{ label: "Фронт: макет", by: "front" }], []).line).toBe("Фронт: макет");
});
test("the first UNPROVEN step decides, and only a running task has a line", () => {
  expect(run([{ label: "a", done: true }, { label: "m", migration: "20261215090000" }], []).line).toBe("Ждёт: миграция 20261215090000");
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
  expect(run([{ label: "build", by: "builder" }], [], null).line).toBe(null);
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
