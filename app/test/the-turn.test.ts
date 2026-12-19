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
const plan = (tasks: Task[], more: Record<string, unknown> = {}) => ({ approved: tasks.map((x) => x.id as string), paused: [] as string[], tasks, now: NOW, load: 0, cores: 8, busy: {} as Record<string, unknown[]>, ...more });
// 17 Dec: busy is counted from the record (busy.mjs); a PR of the task in check is one reason.
const BUSY = [{ kind: "gates", pr: 3600, text: "PR #3600 in check (check in_progress)" }];
const PEER = (more: Record<string, unknown> = {}) => ({ why: WHY, at: ago(5), peer: "toyto", ...more });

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

  it("when the record holds it busy", () => {
    expect(passesTheTurnOn(t("a"), NOW, { a: BUSY })).toBe(true);
    expect(passesTheTurnOn(t("a"), NOW, { a: [] })).toBe(false);
  });

  it("never by a hand «full», whatever it says: only the record passes the turn on (17 Dec 18:11)", () => {
    expect(passesTheTurnOn(t("a", { full: PEER() }), NOW)).toBe(false);
    expect(passesTheTurnOn(t("a", { full: { why: "waits for front's free place, nothing to do here", at: ago(1) } }), NOW)).toBe(false);
    expect(passesTheTurnOn(t("a", { full: PEER() }), NOW, { a: [{ kind: "peer", text: "waits for toyto: mail m1 sent 17:00, no answer yet" }] })).toBe(true);
  });
});

describe("one builder opens no turn below it (Yura, 17 Dec 23:05: five tasks, one builder each)", () => {
  const ONE = [{ kind: "builder", n: 1, since: NOW, text: "builder a90405c5… since 19:53" }];
  const TWO = [{ kind: "builder", n: 2, since: NOW, text: "builder a90405c5…, a067f741… since 19:53" }];
  it("a task whose only busy reason is one builder does not pass the turn on while cores are busy, and opens when free", () => {
    expect(passesTheTurnOn(t("a"), NOW, { a: ONE })).toBe(false);
    // Cores busy (load 4.5 on 8 cores >= 50%): one builder holds the turn shut.
    const busyPlan = plan([t("a"), t("b")], { busy: { a: ONE }, load: 4.5 });
    const r = mayABuilderStart({ ...busyPlan, task: "b" });
    expect(r.ok).toBe(false);
    expect(r.why).toContain("one builder opens no turn below it");
    expect(r.why).toContain("Split «a»");
    // Cores free (load 0 on 8 cores < 50%): one builder opens the turn below it (Yuri, 18 Dec 07:42).
    const freePlan = plan([t("a"), t("b")], { busy: { a: ONE }, load: 0 });
    expect(mayABuilderStart({ ...freePlan, task: "b" }).ok).toBe(true);
  });
  it("a second builder for that same task may start, whatever the load: it is the first of the turn", () => {
    const p = plan([t("a"), t("b")], { busy: { a: ONE }, load: 7.9 });
    expect(mayABuilderStart({ ...p, task: "a" }).ok).toBe(true);
  });
  it("two builders pass the turn on, and so does one builder beside a PR in check", () => {
    expect(passesTheTurnOn(t("a"), NOW, { a: TWO })).toBe(true);
    expect(passesTheTurnOn(t("a"), NOW, { a: [...ONE, ...BUSY] })).toBe(true);
    const p = plan([t("a"), t("b")], { busy: { a: TWO } });
    expect(mayABuilderStart({ ...p, task: "b" }).ok).toBe(true);
  });
  it("one agent seen twice (resumed) is one builder: it opens no turn (18 Dec 00:51)", async () => {
    const { busyReasons } = await import("../../daemon/busy.mjs");
    const reasons = busyReasons({ builder: { from: NOW, agents: ["a6df11b325a68d79c", "a6df11b325a68d79c-2"] } });
    expect(passesTheTurnOn(t("a"), NOW, { a: reasons })).toBe(false);
  });
  it("a builder reason with no count is one builder", () => {
    expect(passesTheTurnOn(t("a"), NOW, { a: [{ kind: "builder", text: "builder ?" }] })).toBe(false);
  });
});

describe("the turn", () => {
  it("is the order minus paused minus done, up to and including the first task that does not pass the turn on", () => {
    const tasks = [t("a", { status: "done" }), t("b", { status: "blocked" }), t("c"), t("p"), t("d"), t("e")];
    expect(theTurn(plan(tasks, { paused: ["p"], busy: { c: BUSY } }))).toEqual({ order: ["b", "c", "d", "e"], first: "d", turn: ["b", "c", "d"] });
  });

  it("has no limit of two: every task passes, every task is in turn", () => {
    const tasks = ["a", "b", "c", "d"].map((id) => t(id));
    expect(theTurn(plan(tasks, { busy: { a: BUSY, b: BUSY, c: BUSY, d: BUSY } }))).toEqual({ order: ["a", "b", "c", "d"], first: null, turn: ["a", "b", "c", "d"] });
  });

  it("is only the top task while the top task does not pass the turn on", () => {
    expect(theTurn(plan([t("a"), t("b"), t("c")])).turn).toEqual(["a"]);
  });

  it("drops an approved id that tasks.json does not have", () => {
    expect(theTurn({ ...plan([t("a")]), approved: ["ghost", "a"] }).turn).toEqual(["a"]);
  });
});

describe("a builder may start", () => {
  const tasks = [t("a"), t("b"), t("c")];
  const busy = { a: BUSY };

  it("for the first task that does not pass the turn on, whatever the load", () => {
    expect(mayABuilderStart({ ...plan(tasks, { load: 20, busy }), task: "b" })).toEqual({ ok: true });
  });

  it("for a task above it only while the 1-minute load is under 70% of the cores", () => {
    expect(mayABuilderStart({ ...plan(tasks, { load: 5.5, busy }), task: "a" })).toEqual({ ok: true });
    const no = mayABuilderStart({ ...plan(tasks, { load: 5.6, busy }), task: "a" });
    expect(no.ok).toBe(false);
    expect(no.why).toContain("70%");
  });

  it("never for a task below it: the refusal names the task above that does not pass, what it counted, and says split it", () => {
    const no = mayABuilderStart({ ...plan(tasks, { busy }), task: "c" });
    expect(no.ok).toBe(false);
    expect(no.why).toContain("«b»");
    expect(no.why).toContain("«a» (1): busy: PR #3600 in check");
    expect(no.why).toContain("«b» (2): not busy");
    expect(no.why).toMatch(/split/i);
    expect(no.why).toContain("«full»");
  });

  it("for a lower task once every task above it passes the turn on, the load allowing", () => {
    const all = [t("a", { status: "blocked" }), t("b"), t("c"), t("d")];
    expect(mayABuilderStart({ ...plan(all, { load: 7.9, busy: { b: BUSY } }), task: "c" })).toEqual({ ok: true });
    expect(mayABuilderStart({ ...plan(all), task: "d" }).ok).toBe(false);
  });

  it("refuses a task out of the order, paused or done, and says which", () => {
    expect(mayABuilderStart({ ...plan(tasks), task: "zzz" }).why).toContain("not in Yura's order");
    expect(mayABuilderStart({ ...plan(tasks, { paused: ["b"] }), task: "b" }).why).toContain("paused");
    expect(mayABuilderStart({ ...plan([t("a", { status: "done" }), t("b")]), task: "a" }).why).toContain("done");
  });

  it("uses Meander v2 Governor metrics (busy3, RAM, pressure) over blind load1 when provided", () => {
    const ONE = [{ kind: "builder", n: 1, since: NOW, text: "builder a1 since 18:00" }];
    // load1=6.2 would be refused by blind load1 rules, but Governor says busy3=43% and 33 GiB RAM free!
    expect(mayABuilderStart({ ...plan([t("a"), t("b")], { load: 6.2, busy: { a: ONE }, busy3: 43, ramAvailMb: 33_000, pressure: "ok" }), task: "b" })).toEqual({ ok: true });
    expect(mayABuilderStart({ ...plan(tasks, { load: 6.2, busy, busy3: 43, ramAvailMb: 33_000, pressure: "ok" }), task: "a" })).toEqual({ ok: true });
    // High busy3 or low RAM or pressure != ok refuses task above first
    expect(mayABuilderStart({ ...plan(tasks, { load: 2.0, busy, busy3: 82, ramAvailMb: 33_000, pressure: "ok" }), task: "a" }).why).toContain("Governor");
    expect(mayABuilderStart({ ...plan(tasks, { load: 2.0, busy, busy3: 40, ramAvailMb: 8_000, pressure: "ok" }), task: "a" }).why).toContain("Governor");
    expect(mayABuilderStart({ ...plan(tasks, { load: 2.0, busy, busy3: 40, ramAvailMb: 33_000, pressure: "cpu" }), task: "a" }).why).toContain("Governor");
  });
});
