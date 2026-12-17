/**
 * The turn of Yura's order, one rule for the hook of Agent and for the CPU guard (Yura, 16 Dec 2026 13:25, 18:08 and 18:24:
 * «ты должен форсировать распараллеливание задач вверху. Первые две (даже одна) - это правильный выбор если параллеливание
 * работает и дает прирост. А если нет, то ниже.»). The plan here is invented.
 */
import { describe, expect, it } from "bun:test";
import { mayABuilderStart, passesTheTurnOn, theTurn } from "../../daemon/the-turn.mjs";

const NOW = Date.parse("2026-12-16T18:30:00Z");
const ago = (min: number) => new Date(NOW - min * 60000).toISOString();
const WHY = "its PR waits for the deploy of #3600";
type Task = Record<string, unknown>;
const t = (id: string, more: Task = {}): Task => ({ id, title: id, status: "running", steps: [], ...more });
const plan = (tasks: Task[], more: Record<string, unknown> = {}) => ({ approved: tasks.map((x) => x.id as string), paused: [] as string[], tasks, now: NOW, load: 0, cores: 8, ...more });

describe("one reader of the rule", () => {
  it("the CPU guard and the hook of Agent both read daemon/the-turn.mjs and hold no order of their own", async () => {
    const cores = await Bun.file(new URL("../../daemon/the-cores.mjs", import.meta.url)).text();
    const hook = await Bun.file(new URL("../../check/a-builder-works-only-the-top-tasks.py", import.meta.url)).text();
    expect(cores).toContain("from './the-turn.mjs'");
    expect(hook).toContain('"the-turn.mjs"');
    for (const own of ["waitsOnOthers", "Math.min(2", "turnOf("]) expect(cores).not.toContain(own);
    // 17 Dec 13:45: the first task of the turn was never paused, so a lower task ran on while the third stood. The lowest stands first (the-pause.mjs).
    expect(cores).not.toContain("x.t.id !== read.first");
    expect(cores).toContain("pickToPause(");
    for (const own of ["def waits_for_yura", "def the_tasks_that_may_work"]) expect(hook).not.toContain(own);
  });
});

describe("a task passes the turn on", () => {
  it("when it waits for Yura: blocked, or its first open step is by yuri", () => {
    expect(passesTheTurnOn(t("a", { status: "blocked" }), NOW)).toBe(true);
    expect(passesTheTurnOn(t("a", { steps: [{ label: "x", done: true }, { label: "y", by: "yuri" }] }), NOW)).toBe(true);
    expect(passesTheTurnOn(t("a", { steps: [{ label: "x" }, { label: "y", by: "yuri" }] }), NOW)).toBe(false);
  });

  it("when its «full» says why in 20 characters or more and is under 30 minutes old", () => {
    expect(passesTheTurnOn(t("a", { full: { why: WHY, at: ago(5) } }), NOW)).toBe(true);
    expect(passesTheTurnOn(t("a", { full: { why: WHY, at: ago(29) } }), NOW)).toBe(true);
  });

  it("not when «full» is older than 30 minutes, has a short or empty why, or an «at» that is no time", () => {
    expect(passesTheTurnOn(t("a", { full: { why: WHY, at: ago(31) } }), NOW)).toBe(false);
    expect(passesTheTurnOn(t("a", { full: { why: "waits for CI", at: ago(1) } }), NOW)).toBe(false);
    expect(passesTheTurnOn(t("a", { full: { why: "                         ", at: ago(1) } }), NOW)).toBe(false);
    expect(passesTheTurnOn(t("a", { full: { at: ago(1) } }), NOW)).toBe(false);
    expect(passesTheTurnOn(t("a", { full: { why: WHY, at: "soon" } }), NOW)).toBe(false);
    expect(passesTheTurnOn(t("a", { full: { why: WHY, at: new Date(NOW + 3600000).toISOString() } }), NOW)).toBe(false);
    expect(passesTheTurnOn(t("a", { full: true }), NOW)).toBe(false);
  });
});

describe("the turn", () => {
  it("is the order minus paused minus done, up to and including the first task that does not pass the turn on", () => {
    const tasks = [t("a", { status: "done" }), t("b", { status: "blocked" }), t("c", { full: { why: WHY, at: ago(2) } }), t("p"), t("d"), t("e")];
    expect(theTurn(plan(tasks, { paused: ["p"] }))).toEqual({ order: ["b", "c", "d", "e"], first: "d", turn: ["b", "c", "d"] });
  });

  it("has no limit of two: every task passes, every task is in turn", () => {
    const tasks = ["a", "b", "c", "d"].map((id) => t(id, { full: { why: WHY, at: ago(1) } }));
    expect(theTurn(plan(tasks))).toEqual({ order: ["a", "b", "c", "d"], first: null, turn: ["a", "b", "c", "d"] });
  });

  it("is only the top task while the top task does not pass the turn on", () => {
    expect(theTurn(plan([t("a"), t("b"), t("c")])).turn).toEqual(["a"]);
  });

  it("drops an approved id that tasks.json does not have", () => {
    expect(theTurn({ ...plan([t("a")]), approved: ["ghost", "a"] }).turn).toEqual(["a"]);
  });
});

describe("a builder may start", () => {
  const tasks = [t("a", { full: { why: WHY, at: ago(3) } }), t("b"), t("c")];

  it("for the first task that does not pass the turn on, whatever the load", () => {
    expect(mayABuilderStart({ ...plan(tasks, { load: 20 }), task: "b" })).toEqual({ ok: true });
  });

  it("for a task above it only while the 1-minute load is under 70% of the cores", () => {
    expect(mayABuilderStart({ ...plan(tasks, { load: 5.5 }), task: "a" })).toEqual({ ok: true });
    const no = mayABuilderStart({ ...plan(tasks, { load: 5.6 }), task: "a" });
    expect(no.ok).toBe(false);
    expect(no.why).toContain("70%");
  });

  it("never for a task below it: the refusal names the task above that is not full and says split it or write its «full»", () => {
    const no = mayABuilderStart({ ...plan(tasks), task: "c" });
    expect(no.ok).toBe(false);
    expect(no.why).toContain("«b»");
    expect(no.why).toMatch(/split/i);
    expect(no.why).toContain("«full»");
  });

  it("for a lower task once every task above it passes the turn on, the load allowing", () => {
    const all = [t("a", { status: "blocked" }), t("b", { full: { why: WHY, at: ago(1) } }), t("c"), t("d")];
    expect(mayABuilderStart({ ...plan(all, { load: 7.9 }), task: "c" })).toEqual({ ok: true });
    expect(mayABuilderStart({ ...plan(all), task: "d" }).ok).toBe(false);
  });

  it("refuses a task out of the order, paused or done, and says which", () => {
    expect(mayABuilderStart({ ...plan(tasks), task: "zzz" }).why).toContain("not in Yura's order");
    expect(mayABuilderStart({ ...plan(tasks, { paused: ["b"] }), task: "b" }).why).toContain("paused");
    expect(mayABuilderStart({ ...plan([t("a", { status: "done" }), t("b")]), task: "a" }).why).toContain("done");
  });
});
