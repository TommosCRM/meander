import { describe, expect, it } from "bun:test";
import { approvalsOf, canDecline, liveOf, pressed, theDeclineMessage, sectionsOf, soonAfter, tasksOf, theFileAfter, theOrderMessage, theQuestionMessage, theRelay } from "../src/plan";

const who = { owner: "Alex", lead: "lead" };
const RELAY = theRelay(who);

const tasks = tasksOf(JSON.stringify([
  { id: "a", title: "A", status: "running" }, { id: "b", title: "B", status: "done" }, { id: "c", title: "C", status: "new" }, { id: "d", title: "D", status: "new", asks: ["Q1", "Q2"] },
]));
const w = { approved: ["a", "b", "c"], paused: [], started: [], checked: [], declined: [] };

describe("the writes of the file of approvals, as the pane makes them", () => {
  it("keeps every other field and writes the moment", () => {
    const before = JSON.stringify({ approved: ["a"], paused: [], started: [], checked: ["b"], note: "kept", extra: { x: 1 } });
    const { text, words } = theFileAfter(before, { kind: "approve", id: "c" }, tasks, "2026-12-02T15:00:00.000Z");
    expect(JSON.parse(text)).toEqual({ approved: ["a", "c"], paused: [], started: [], checked: ["b"], declined: [], note: "kept", extra: { x: 1 }, at: "2026-12-02T15:00:00.000Z" });
    expect(words.approved).toEqual(["a", "c"]);
    expect(theFileAfter(null, { kind: "approve", id: "a" }, tasks, "t").words).toEqual({ approved: ["a"], paused: [], started: [], checked: [], declined: [] });
  });
  it("approve once; drop takes it from every list; pause and start swap; works marks once", () => {
    expect(pressed(w, { kind: "approve", id: "a" }, tasks).approved).toEqual(["a", "b", "c"]);
    expect(pressed({ ...w, paused: ["a"], started: ["a"] }, { kind: "drop", id: "a" }, tasks)).toEqual({ approved: ["b", "c"], paused: [], started: [], checked: [], declined: [] });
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
    expect(theOrderMessage(who, tasks, { approved: ["a", "c"], paused: ["c"], started: [], checked: ["b"], declined: [] })).toBe(RELAY + "Окно плана: Alex нажал в окне. Утверждено, по порядку: 1. A [РАБОТАЕТ]; 2. C [ПАУЗА]. Проверено, работает: B.");
    expect(theOrderMessage(who, tasks, { approved: [], paused: [], started: [], checked: [], declined: [] })).toBe(RELAY + "Окно плана: Alex нажал в окне. Утверждено, по порядку: ничего.");
    expect(theQuestionMessage(who, tasks[3]!)).toContain("первый из: Q1; Q2.");
  });
  it("the sections, as the pane draws them", () => {
    expect(sectionsOf(tasks, { ...w, checked: [] })).toEqual({ ok: ["a", "c"], waits: ["d"], ready: ["b"], done: [], turn: ["a"], declined: [] });
  });
  it("«Отказ» takes the task from approved, paused and started and into declined; it leaves every other section for its own", () => {
    const after = pressed({ ...w, paused: ["a"], started: ["a", "c"], checked: ["b"] }, { kind: "decline", id: "a" }, tasks);
    expect(after).toEqual({ approved: ["b", "c"], paused: [], started: ["c"], checked: ["b"], declined: ["a"] });
    expect(pressed(after, { kind: "decline", id: "a" }, tasks).declined).toEqual(["a"]);
    expect(sectionsOf(tasks, after)).toEqual({ ok: ["c"], waits: ["d"], ready: [], done: ["b"], turn: ["c"], declined: ["a"] });
    expect(sectionsOf(tasks, { ...after, declined: ["a", "b", "d"] })).toMatchObject({ ok: ["c"], waits: [], ready: [], done: [], declined: ["a", "b", "d"] });
  });
  it("«Отказ» shows on a task that waits for approval, not on an approved, done or refused one", () => {
    const ids = tasks.filter((t) => canDecline(t, { ...w, declined: ["x"] })).map((t) => t.id);
    expect(ids).toEqual(["d"]);
    expect(canDecline(tasks[3]!, { ...w, declined: ["d"] })).toBe(false);
    expect(sectionsOf(tasks, w).waits.every((id) => canDecline(tasks.find((t) => t.id === id)!, w))).toBe(true);
  });
  it("«Вернуть» takes it from declined only; «Утвердить» on a declined task takes it from declined too", () => {
    const no = { ...w, approved: ["c"], declined: ["a", "d"] };
    expect(pressed(no, { kind: "restore", id: "a" }, tasks)).toEqual({ ...no, declined: ["d"] });
    expect(pressed(no, { kind: "approve", id: "d" }, tasks)).toEqual({ ...no, approved: ["c", "d"], declined: ["a"] });
  });
  it("«Отказ» sends the pane's words, and the order message follows in 15 s like every press", () => {
    expect(theDeclineMessage(who, tasks[0]!)).toBe(RELAY + "Окно плана: Alex нажал «Отказ» у задачи «A» (a). Это решение: задачу не делать. Останови её сборщиков, закрой её открытые PR с причиной, запиши отказ в inbox и в заметку задачи.");
    expect([soonAfter({ kind: "decline", id: "a" }), soonAfter({ kind: "restore", id: "a" })]).toEqual([15000, 15000]);
  });
  it("the file of approvals reads and keeps declined", () => {
    expect(approvalsOf('{"approved":["a"],"declined":["d",5]}').declined).toEqual(["d"]);
    expect(approvalsOf('{"approved":["a"]}').declined).toEqual([]);
  });
});

it("a live step carries waits and unproven as the daemon sends them", () => {
  const l = liveOf(JSON.stringify({ at: "x", ok: true, tasks: { a: { working: false, now: [], waits: [], steps: [{ label: "y", done: false, runs: false, red: false, waits: true, unproven: false }, { label: "z", done: false, unproven: true }] } } }));
  expect(l.tasks.a.steps.map((s) => [s.waits, s.unproven])).toEqual([[true, false], [false, true]]);
});
