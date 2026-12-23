import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { theApp } from "../src/server";
import type { APush } from "../src/push-rule";

// Yura, 23 Dec 2026, 17:57: «когда я в меандре на телефоне нажимаю "задать вопрос", я ожидаю увидеть вопрос. но этого не
// происходит». The press opens the question; with none yet the phone says who writes it, then that the lead is busy. Never silence.
const TASKS = [
  { id: "ready", title: "Ready", status: "blocked", asks: ["Берём А?"] },
  { id: "his", title: "His", status: "blocked", asks: ["Какой порог?"] },
  { id: "other", title: "Other", status: "running", asks: ["Какой цвет?"] },
];
const aQuestion = (id: string, task: string, question: string, over = {}) => ({ id, at: "2026-12-23T17:00:00.000Z", task, header: "h", question, situation: ["Факт один.", "Факт два."], options: [{ label: "Да (рекомендую)", description: "Меняет А." }, { label: "Нет", description: "Меняет Б." }], state: "open", ...over });
const READY = aQuestion("q-0000000a", "ready", "Берём А?"), HIS = aQuestion("q-0000000b", "his", "Порог 80?", { at: "2026-12-23T17:58:00.000Z" });
const PRESSED = Date.parse("2026-12-23T17:57:00Z"), MINUTE = 60_000;

describe("the server", () => {
  const ORIGIN = "https://plan.example";
  let app: ReturnType<typeof theApp>, plan: string, state: string, clock: number, pushes: APush[];
  const anApp = () => { const a = theApp({ planDir: plan, approvalsFile: "approvals.json", who: { owner: "Alex", lead: "lead" }, stateDir: state, rpID: "plan.example", origin: ORIGIN, pages: { dir: plan, publicFiles: new Set() }, now: () => clock, send: async (p) => { pushes.push(p); } }); a.readThePlan(); a.readTheQuestions(); return a; };
  beforeEach(() => {
    plan = mkdtempSync(join(tmpdir(), "press-")); state = mkdtempSync(join(tmpdir(), "press-state-"));
    clock = PRESSED; pushes = [];
    writeFileSync(join(plan, "tasks.json"), JSON.stringify(TASKS));
    app = anApp();
  });
  afterEach(() => { for (const d of [plan, state]) rmSync(d, { recursive: true, force: true }); });
  const file = (...all: object[]) => writeFileSync(join(plan, "questions.json"), JSON.stringify(all));
  const ask = async (id: string) => (await app.fetch(new Request(ORIGIN + "/api/say", { method: "POST", body: JSON.stringify({ kind: "ask", id }), headers: { origin: ORIGIN, "content-type": "application/json", cookie: "plan_session=" + app.store.aSession(clock) } }))).status;
  const said = () => (existsSync(join(plan, "presses.jsonl")) ? readFileSync(join(plan, "presses.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).text as string) : []);

  it("a press at a task with an open question orders nothing, also when the question came since the last look", async () => {
    file(READY);
    expect(await ask("ready")).toBe(200);
    expect(said()).toEqual([]);
    expect(app.view.questions.map((q) => q.id)).toEqual([READY.id]);
    expect(app.view.awaited).toEqual({});
  });
  it("a press with no question orders it by bin/meander-ask, not by the window, and is kept with its moment, also after a restart", async () => {
    expect(await ask("his")).toBe(200);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toMatch(/\/bin\/meander-ask, не окном AskUserQuestion/);
    expect(said()[0]).toEndWith("первый из: Какой порог?.");
    expect(app.view.awaited).toEqual({ his: "2026-12-23T17:57:00.000Z" });
    app = anApp();
    expect(app.view.awaited).toEqual({ his: "2026-12-23T17:57:00.000Z" });
  });
  it("a second press inside three minutes orders nothing more; a later one orders again, with its own moment", async () => {
    await ask("his");
    clock += 2 * MINUTE; await ask("his");
    expect(said()).toHaveLength(1);
    clock += MINUTE; await ask("his");
    expect(said()).toHaveLength(2);
    expect(app.view.awaited).toEqual({ his: "2026-12-23T18:00:00.000Z" });
  });
  it("the wait ends when the question comes, with one push that opens it; a question of another task ends nothing", async () => {
    await ask("his");
    file(READY);
    app.readTheQuestions();
    expect(Object.keys(app.view.awaited)).toEqual(["his"]);
    file(READY, HIS);
    expect(app.readTheQuestions()).toBe(true);
    expect(app.view.awaited).toEqual({});
    expect(pushes.at(-1)).toMatchObject({ title: "Вопрос: His", url: "/?q=" + HIS.id });
  });
  it("the wait ends when the task asks him nothing more, and after a day", async () => {
    await ask("his"); await ask("other");
    writeFileSync(join(plan, "tasks.json"), JSON.stringify(TASKS.map((t) => (t.id === "his" ? { ...t, asks: [] } : t))));
    app.readThePlan();
    expect(app.readTheQuestions()).toBe(true);
    expect(Object.keys(app.view.awaited)).toEqual(["other"]);
    clock += 24 * 60 * MINUTE;
    app.readTheQuestions();
    expect(app.view.awaited).toEqual({});
  });
});

// web/app.ts against a stand-in of the few browser objects it touches, as in the-phone-asks.test.ts.
type El = { innerHTML: string; click?: (e: unknown) => unknown; onclick?: (e: unknown) => unknown; oninput?: (e: unknown) => unknown; addEventListener: (k: string, f: (e: unknown) => unknown) => void };
const el = (): El => ({ innerHTML: "", addEventListener(_, f) { this.click = f; } });
const root = el(), asking = el();
let stream: { onmessage?: (m: { data: string }) => void } = {}, tick = () => {}, clock = PRESSED;
const sent: { path: string; body: unknown }[] = [], scrolls: number[] = [];
const fine = { ok: true, status: 200, json: async () => ({}) as unknown };
let reply: () => Promise<unknown> = async () => fine;
const g = globalThis as Record<string, unknown>;
const kept = { fetch: g.fetch, setInterval: g.setInterval }, realNow = Date.now;
const own = {
  document: { getElementById: (id: string) => (id === "questions" ? asking : root) },
  window: { scrollTo: (_: number, y: number) => scrolls.push(y) }, navigator: {},
  EventSource: class { constructor() { stream = this as typeof stream; } },
};
Object.assign(g, own, { setInterval: (f: () => void) => { tick = f; return 0; } });
await import("../web/app.ts?opens" as string);
g.setInterval = kept.setInterval;

describe("the phone", () => {
  beforeEach(() => {
    Object.assign(g, own, { fetch: async (path: string, o: { body: string }) => { sent.push({ path, body: JSON.parse(o.body) }); return reply(); } });
    Date.now = () => clock;
    clock = PRESSED; reply = async () => fine;
    look();
    sent.length = scrolls.length = 0;
  });
  afterEach(() => { Date.now = realNow; g.fetch = kept.fetch; });
  const inTheView = (q: ReturnType<typeof aQuestion>) => ({ ...q, title: TASKS.find((t) => t.id === q.task)!.title });
  function look(questions: ReturnType<typeof aQuestion>[] = [], awaited: Record<string, string> = {}) {
    stream.onmessage!({ data: JSON.stringify({ tasks: TASKS.map((t) => ({ note: "", source: "", explain: "", check: "", steps: [], prs: [], left: [], ...t })), words: { approved: TASKS.map((t) => t.id), paused: [], started: [], checked: [], declined: [] }, live: { at: "", error: "", tasks: {} }, error: "", conflicts: [], questions: questions.map(inTheView), awaited }) });
  }
  const press = (act: string, id: string) => root.click!({ target: { closest: () => ({ dataset: { act, id }, disabled: false }) } });
  const tap = (act: string, id = "") => asking.onclick!({ target: { closest: () => ({ dataset: { act, id } }) } });
  const row = (id: string) => root.innerHTML.split('<div class="row').find((r) => r.includes('data-act="open" data-id="' + id + '"'))!;
  const opened = async (id: string) => { if (!row(id).startsWith(" open")) await press("open", id); return row(id); };
  const WRITES = "Лид пишет вопрос. Он появится здесь.", BUSY = "Вопрос ещё не готов: лид занят.";
  const at = new Date(PRESSED).toISOString();

  it("the button says what the press does", async () => {
    look([READY]);
    expect(await opened("ready")).toContain(">Ответить на вопрос<");
    expect(row("ready")).not.toContain("Задать вопрос");
    expect(await opened("his")).toContain(">Задать вопрос<");
    expect(row("his")).not.toContain("Ответить на вопрос");
  });
  it("«Ответить на вопрос» brings that question up, ready to answer, and orders nothing", async () => {
    look([READY, HIS]);
    expect(asking.innerHTML).toContain("Берём А?");
    await press("answer-it", "his");
    expect(asking.innerHTML).toContain("Порог 80?");
    expect(scrolls).toEqual([0]);
    expect(sent).toEqual([]);
  });
  it("«Задать вопрос» says at once that the lead writes it, before the server answers, and other questions stay a tap away", async () => {
    look([READY]);
    let done = (_: unknown) => {};
    reply = () => new Promise((r) => { done = r; });
    const pressing = press("ask", "his");
    expect(asking.innerHTML).toContain(WRITES);
    expect(asking.innerHTML).toContain("<b>His</b>");
    expect(scrolls).toEqual([0]);
    look([READY]); // A look of the server that does not know the press yet.
    expect(asking.innerHTML).toContain(WRITES);
    done(fine); await pressing;
    expect(asking.innerHTML).toContain(WRITES);
    look([READY], { his: at });
    expect(asking.innerHTML).toContain("2 из 2");
    await tap("next");
    expect(asking.innerHTML).toContain("Берём А?");
    await press("ask", "his");
    expect(asking.innerHTML).toContain(WRITES);
    expect(sent).toEqual([{ path: "/api/say", body: { kind: "ask", id: "his" } }]);
  });
  it("after three minutes it says that the lead is busy, with the hour of his press in London; a new press asks again", async () => {
    look([], { his: at });
    clock += 3 * MINUTE - 1000; tick();
    expect(asking.innerHTML).toContain(WRITES);
    clock += 1000; tick();
    expect(asking.innerHTML).not.toContain(WRITES);
    expect(asking.innerHTML).toContain(BUSY);
    expect(asking.innerHTML).toContain("в 17:57");
    await press("ask", "his");
    expect(sent).toHaveLength(1);
    expect(asking.innerHTML).toContain(WRITES);
  });
  it("the question that comes opens at the place of the wait by itself", async () => {
    look([READY], { his: at });
    await press("ask", "his");
    scrolls.length = 0;
    look([READY, HIS]);
    expect(asking.innerHTML).toContain("Порог 80?");
    expect(asking.innerHTML).not.toContain(WRITES);
    expect(scrolls).toEqual([0]);
  });
  it("it also opens when he looks at another question, but takes no answer he has begun from him", async () => {
    look([READY], { his: at });
    expect(asking.innerHTML).toContain("Берём А?");
    look([READY, HIS]);
    expect(asking.innerHTML).toContain("Порог 80?");
    look([READY], { his: at });
    await tap("choose", "own");
    asking.oninput!({ target: { value: "Сам" } });
    scrolls.length = 0;
    look([READY, HIS]);
    expect(asking.innerHTML).toContain("Берём А?");
    expect(asking.innerHTML).toContain("1 из 2");
    expect(asking.innerHTML).toContain("<textarea");
    expect(scrolls).toEqual([]);
  });
  it("a press that was not written says so at the same place", async () => {
    reply = async () => { throw new Error("offline"); };
    await press("ask", "his");
    expect(asking.innerHTML).toContain("Не записано: нет связи. Нажми ещё раз.");
    expect(asking.innerHTML).not.toContain(WRITES);
    reply = async () => ({ ok: false, status: 400, json: async () => ({ error: "Нет такой задачи или кнопки." }) });
    await press("ask", "his");
    expect(asking.innerHTML).toContain("Не записано: Нет такой задачи или кнопки.");
  });
});
afterAll(() => { Object.assign(g, kept); Date.now = realNow; });
