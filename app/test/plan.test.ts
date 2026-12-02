import { describe, expect, it } from "bun:test";
import { pressed, sectionsOf, soonAfter, tasksOf, theFileAfter, theOrderMessage, theQuestionMessage, theRelay } from "../src/plan";

const who = { owner: "Alex", lead: "lead" };
const RELAY = theRelay(who);

const tasks = tasksOf(JSON.stringify([
  { id: "a", title: "A", status: "running" }, { id: "b", title: "B", status: "done" }, { id: "c", title: "C", status: "new" }, { id: "d", title: "D", status: "new", asks: ["Q1", "Q2"] },
]));
const w = { approved: ["a", "b", "c"], paused: [], started: [], checked: [] };

describe("the writes of the file of approvals, as the pane makes them", () => {
  it("keeps every other field and writes the moment", () => {
    const before = JSON.stringify({ approved: ["a"], paused: [], started: [], checked: ["b"], note: "kept", extra: { x: 1 } });
    const { text, words } = theFileAfter(before, { kind: "approve", id: "c" }, tasks, "2026-12-02T15:00:00.000Z");
    expect(JSON.parse(text)).toEqual({ approved: ["a", "c"], paused: [], started: [], checked: ["b"], note: "kept", extra: { x: 1 }, at: "2026-12-02T15:00:00.000Z" });
    expect(words.approved).toEqual(["a", "c"]);
    expect(theFileAfter(null, { kind: "approve", id: "a" }, tasks, "t").words).toEqual({ approved: ["a"], paused: [], started: [], checked: [] });
  });
  it("approve once; drop takes it from every list; pause and start swap; works marks once", () => {
    expect(pressed(w, { kind: "approve", id: "a" }, tasks).approved).toEqual(["a", "b", "c"]);
    expect(pressed({ ...w, paused: ["a"], started: ["a"] }, { kind: "drop", id: "a" }, tasks)).toEqual({ approved: ["b", "c"], paused: [], started: [], checked: [] });
    expect(pressed({ ...w, started: ["c"] }, { kind: "pause", id: "c" }, tasks)).toMatchObject({ paused: ["c"], started: [] });
    expect(pressed({ ...w, paused: ["c"] }, { kind: "start", id: "c" }, tasks)).toMatchObject({ paused: [], started: ["c"] });
    expect(pressed({ ...w, checked: ["b"] }, { kind: "works", id: "b" }, tasks).checked).toEqual(["b"]);
  });
  it("up and down swap with the next one a person sees: a finished task between them keeps its place", () => {
    expect(pressed(w, { kind: "down", id: "a" }, tasks).approved).toEqual(["c", "b", "a"]);
    expect(pressed(w, { kind: "up", id: "c" }, tasks).approved).toEqual(["c", "b", "a"]);
    expect(pressed(w, { kind: "up", id: "a" }, tasks)).toBe(w);
    expect(pressed(w, { kind: "down", id: "c" }, tasks)).toBe(w);
  });
  it("the order message follows in 15 s, or 3 s for pause and start; its words are the pane's", () => {
    expect([soonAfter({ kind: "approve", id: "a" }), soonAfter({ kind: "pause", id: "a" }), soonAfter({ kind: "start", id: "a" })]).toEqual([15000, 3000, 3000]);
    expect(theOrderMessage(who, tasks, { approved: ["a", "c"], paused: ["c"], started: [], checked: ["b"] })).toBe(RELAY + "Окно плана: Alex нажал в окне. Утверждено, по порядку: 1. A [РАБОТАЕТ]; 2. C [ПАУЗА]. Проверено, работает: B.");
    expect(theOrderMessage(who, tasks, { approved: [], paused: [], started: [], checked: [] })).toBe(RELAY + "Окно плана: Alex нажал в окне. Утверждено, по порядку: ничего.");
    expect(theQuestionMessage(who, tasks[3]!)).toContain("первый из: Q1; Q2.");
  });
  it("the sections, as the pane draws them", () => {
    expect(sectionsOf(tasks, { ...w, checked: [] })).toEqual({ ok: ["a", "c"], waits: ["d"], ready: ["b"], done: [], turn: ["a"] });
  });
});
