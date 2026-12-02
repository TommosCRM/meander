import { describe, expect, it } from "bun:test";
import { STILL_FOR_MS, THE_BOUND_MS, ThePushRule, type ALook } from "../src/push-rule";
import type { Task } from "../src/plan";

const t = (id: string, status: Task["status"]): Task => ({ id, title: id.toUpperCase(), status, note: "", source: "", explain: "", check: "", asks: [], steps: [], prs: [] });
const look = (over: Partial<ALook> = {}): ALook => ({
  tasks: [t("a", "running"), t("b", "new"), t("c", "new")],
  words: { approved: ["a", "b"], paused: [], started: [], checked: [], declined: [] },
  live: { at: "", error: "", tasks: { a: { working: true, now: [], waits: [], steps: [] } } },
  conflicts: new Set(),
  ...over,
});
const MIN = 60_000;

describe("what pushes", () => {
  it("nothing at the first look, and nothing while nothing changes", () => {
    const r = new ThePushRule();
    expect(r.observe(look(), 0)).toBeNull();
    expect(r.observe(look(), 2000)).toBeNull();
  });
  it("a task that becomes «Готово, проверяй» pushes once; one already there does not", () => {
    const r = new ThePushRule();
    r.observe(look(), 0);
    const done = look({ tasks: [t("a", "running"), t("b", "done"), t("c", "new")] });
    expect(r.observe(done, 1000)?.lines).toEqual(["Готово, проверяй: B"]);
    expect(r.observe(done, 20 * MIN)).toBeNull();
    // Checked by the owner: it leaves «Готово, проверяй», and nothing pushes.
    expect(r.observe({ ...done, words: { ...done.words, checked: ["b"] } }, 40 * MIN)).toBeNull();
  });
  it("red tests and a conflict push; a change that is no stand does not (approve, pause, a new step)", () => {
    const r = new ThePushRule();
    r.observe(look(), 0);
    expect(r.observe(look({ words: { approved: ["a", "b", "c"], paused: ["b"], started: [], checked: [], declined: [] } }), 1000)).toBeNull();
    const red = look({ live: { at: "", error: "", tasks: { a: { working: true, now: [], waits: [{ text: "#3101: тесты красные", since: "" }], steps: [] } } } });
    expect(r.observe(red, 2000)?.lines).toEqual(["Тесты красные: A"]);
    expect(r.observe({ ...red, conflicts: new Set(["b"]) }, 2000 + THE_BOUND_MS)?.lines).toEqual(["Конфликт с main: B"]);
  });
  it("a task in turn with no work for 4 hours pushes once; work again resets it", () => {
    const r = new ThePushRule();
    const still = look({ live: { at: "", error: "", tasks: { a: { working: false, now: [], waits: [], steps: [] } } } });
    expect(r.observe(still, 0)).toBeNull();
    expect(r.observe(still, STILL_FOR_MS - 1)).toBeNull();
    expect(r.observe(still, STILL_FOR_MS)?.lines).toEqual(["Стоит 4 ч: A"]);
    expect(r.observe(still, 2 * STILL_FOR_MS)).toBeNull();
    r.observe(look(), 2 * STILL_FOR_MS + 1);
    expect(r.observe(still, 2 * STILL_FOR_MS + 2)).toBeNull();
    expect(r.observe(still, 3 * STILL_FOR_MS + 2)?.lines).toEqual(["Стоит 4 ч: A"]);
    // A task not in turn (approved, not started, status new) is never «still».
    const r2 = new ThePushRule();
    const b = look({ words: { approved: ["b"], paused: [], started: [], checked: [], declined: [] }, live: { at: "", error: "", tasks: {} } });
    r2.observe(b, 0);
    expect(r2.observe(b, STILL_FOR_MS * 2)).toBeNull();
  });
});

describe("at most one push in 10 minutes", () => {
  it("a second change inside the bound waits, and goes with the next one when the bound has passed", () => {
    const r = new ThePushRule();
    r.observe(look(), 0);
    expect(r.observe(look({ tasks: [t("a", "running"), t("b", "done"), t("c", "new")] }), MIN)?.lines).toEqual(["Готово, проверяй: B"]);
    const both = look({ tasks: [t("a", "done"), t("b", "done"), t("c", "new")] });
    expect(r.observe(both, 2 * MIN)).toBeNull();
    expect(r.observe(both, MIN + THE_BOUND_MS - 1)).toBeNull();
    const out = r.observe(both, MIN + THE_BOUND_MS);
    expect(out?.lines).toEqual(["Готово, проверяй: A"]);
    expect(out?.body).toBe("Готово, проверяй: A");
    expect(r.observe(both, 3 * THE_BOUND_MS)).toBeNull();
  });
});
