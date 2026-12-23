import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { theApp } from "../src/server";
import * as Asks from "../../daemon/asks.mjs";

// Yura, 23 Dec 2026, 17:32: he pressed «Задать вопрос» at a task whose only ask began «Тойто: …», and the lead got an order to open a
// question that did not exist. The button stands only when an open question of the task waits for him, or an ask is his.
const { hisWaitOf, isHisAsk, whomAnAskWaitsFor } = Asks as any;

describe("whose an ask is", () => {
  it("one that begins with another's name is not his; every other one is", () => {
    for (const a of ["Тойто: две правки цены и новый замер", "Toyto (Лев): шаги заказа", "toyto: ушло ли письмо", "Фронт чинит кнопку «ещё»", "Wintermute: её форма", "ревьюер: вердикт", "Лид: слить", "Сборщик: проба", " Тойто: пробел", { text: "Фронт: картинка" }]) expect([a, isHisAsk(a)]).toEqual([a, false]);
    for (const a of ["Какой порог?", "Ящик прогревается с 11 дек", "Лидер продаж: кто он?", "Сборка: какая?", "Фронтон или крыша?", "Ответить Тойто: да или нет?", { text: "Подключить Stripe" }]) expect([a, isHisAsk(a)]).toEqual([a, true]);
  });
  it("the pane at the desk holds the same names, letter for letter", () => {
    for (const name of ["ANOTHER", "HIS_WAIT"]) {
      const names = (file: string) => new RegExp("^const " + name + " = .+$", "m").exec(readFileSync(join(import.meta.dir, "../..", file), "utf8"))?.[0];
      expect(names("daemon/asks.mjs")).toBeTruthy();
      expect(names("pane/hooks/register.tsx")).toBe(names("daemon/asks.mjs"));
    }
  });
  // Yura, 9 Dec 2026, 19:55: a task that waits for him in a «Ждёт: Юра …» line carries the button too.
  it("a line «Ждёт: Юра …» is his wait: the words after his name; a line of another, or of no wait, is not", () => {
    for (const [line, words] of [["Ждёт: Юра, какой порог брать", "какой порог брать"], ["Ждёт: Юрий (ответить клиенту)", "ответить клиенту"], [" Ждёт: Юра — его слово", "его слово"], ["Ждёт: Юру: да или нет", "да или нет"], ["Ждёт: Yura, his word", "his word"], ["Ждёт: Юра", "Ждёт: Юра"]]) expect([line, hisWaitOf(line)]).toEqual([line, words]);
    for (const line of ["Ждёт: Тойто сдаёт CI", "Ждёт: Юристы клиента", "Фронт: Юра посмотрит", "Ждёт: ответ Юры", "Юра"]) expect([line, hisWaitOf(line)]).toEqual([line, ""]);
  });
  it("another's ask is said in words", () => {
    expect(whomAnAskWaitsFor("Тойто: две правки цены")).toBe("Ждёт: Тойто — две правки цены");
    expect(whomAnAskWaitsFor("Toyto (Лев): шаги заказа: три")).toBe("Ждёт: Toyto (Лев) — шаги заказа: три");
    expect(whomAnAskWaitsFor("Фронт чинит кнопку: «ещё»")).toBe("Ждёт: Фронт чинит кнопку: «ещё»");
  });
});

const TASKS = [
  { id: "peer", title: "Peer", status: "blocked", asks: ["Тойто: две правки цены"] },
  { id: "left", title: "Left", status: "blocked", asks: ["Фронт: картинка"], left: ["Ждёт: Тойто сдаёт CI"] },
  { id: "his", title: "His", status: "blocked", asks: ["Тойто: замер", "Какой порог?"] },
  { id: "open", title: "Open", status: "running", asks: [] },
  { id: "none", title: "None", status: "running", asks: [] },
  { id: "word", title: "Word", status: "blocked", asks: ["Тойто: замер"], left: ["Сборка", "Ждёт: Юра, какой порог брать"] },
];
const QUESTION = { id: "q-0000000a", at: "2026-12-23T17:00:00.000Z", task: "open", header: "h", question: "Берём А?", situation: ["Факт один.", "Факт два."], options: [{ label: "Да (рекомендую)", description: "Меняет А." }, { label: "Нет", description: "Меняет Б." }], state: "open" };

describe("the phone's server", () => {
  const ORIGIN = "https://plan.example";
  let app: ReturnType<typeof theApp>, dirs: string[], plan: string;
  const dir = () => { const d = mkdtempSync(join(tmpdir(), "his-")); dirs.push(d); return d; };
  beforeEach(() => {
    dirs = []; plan = dir();
    writeFileSync(join(plan, "tasks.json"), JSON.stringify(TASKS));
    app = theApp({ planDir: plan, approvalsFile: "approvals.json", who: { owner: "Alex", lead: "lead" }, stateDir: dir(), rpID: "plan.example", origin: ORIGIN, pages: { dir: dir(), publicFiles: new Set() }, send: null });
    app.readThePlan();
  });
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const questions = (...all: object[]) => { writeFileSync(join(plan, "questions.json"), JSON.stringify(all)); app.readTheQuestions(); };
  const ask = async (id: string) => (await app.fetch(new Request(ORIGIN + "/api/say", { method: "POST", body: JSON.stringify({ kind: "ask", id }), headers: { origin: ORIGIN, "content-type": "application/json", cookie: "plan_session=" + app.store.aSession(Date.now()) } }))).status;
  const said = () => (existsSync(join(plan, "presses.jsonl")) ? readFileSync(join(plan, "presses.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).text as string) : []);

  it("a press at a task that waits for another gives the lead no order", async () => {
    for (const id of ["peer", "left", "none", "open"]) expect([id, await ask(id)]).toEqual([id, 400]);
    expect(said()).toEqual([]);
  });
  it("the order names his ask only, never another's", async () => {
    expect(await ask("his")).toBe(200);
    expect(said()[0]).toContain("первый из: Какой порог?.");
    expect(said()[0]).not.toContain("замер");
  });
  it("a line «Ждёт: Юра …» can be asked: the order names the words after his name", async () => {
    expect(await ask("word")).toBe(200);
    expect(said()[0]).toEndWith("первый из: какой порог брать.");
  });
  it("an open question of the task can be asked, by its id; a withdrawn one, or one of another task, cannot", async () => {
    questions(QUESTION);
    expect(await ask("none")).toBe(400);
    expect(await ask("open")).toBe(200);
    expect(said()[0]).toContain("«Берём А?» (q-0000000a, уже стоит в Meander)");
    questions({ ...QUESTION, state: "withdrawn" });
    expect(await ask("open")).toBe(400);
  });
});

// web/app.ts against a stand-in of the few browser objects it touches, as in the-phone-asks.test.ts.
type El = { innerHTML: string; click?: (e: unknown) => unknown; addEventListener: (k: string, f: (e: unknown) => unknown) => void };
const el = (): El => ({ innerHTML: "", addEventListener(_, f) { this.click = f; } });
const root = el(), asking = el();
let stream: { onmessage?: (m: { data: string }) => void } = {};
const g = globalThis as Record<string, unknown>;
const realInterval = g.setInterval;
Object.assign(g, { document: { getElementById: (id: string) => (id === "questions" ? asking : root) }, window: {}, navigator: {}, EventSource: class { constructor() { stream = this as typeof stream; } }, setInterval: () => 0 });
await import("../web/app.ts?his" as string);
g.setInterval = realInterval;

describe("the phone", () => {
  const view = (questions: object[], paused: string[] = []) => ({ tasks: TASKS.map((t) => ({ note: "", source: "", explain: "", check: "", steps: [], prs: [], left: [], ...t })), words: { approved: TASKS.map((t) => t.id), paused, started: [], checked: [], declined: [] }, live: { at: "", error: "", tasks: {} }, error: "", conflicts: [], questions });
  const look = (questions: object[] = [], paused: string[] = []) => stream.onmessage!({ data: JSON.stringify(view(questions, paused)) });
  const row = (id: string) => root.innerHTML.split('<div class="row').find((r) => r.includes('data-act="open" data-id="' + id + '"'))!;
  const opened = async (id: string) => { if (!row(id).startsWith(" open")) await root.click!({ target: { closest: () => ({ dataset: { act: "open", id }, disabled: false }) } }); return row(id); };
  const BUTTON = "Задать вопрос";

  it("a blocked task that waits for another says whom, closed and opened, in no red and with no button", async () => {
    look();
    expect(row("peer")).toContain("Ждёт: Тойто — две правки цены");
    expect(row("left")).toContain("Ждёт: Тойто сдаёт CI");
    for (const id of ["peer", "left"]) { const r = await opened(id); expect(r).not.toContain(BUTTON); expect(r).not.toContain('class="red"'); }
    expect(row("left")).toContain("Ждёт: Фронт — картинка");
  });
  it("his ask is red and has the button; another's ask beside it is not red", async () => {
    look();
    const r = await opened("his");
    expect(r).toContain(BUTTON);
    expect(r).toContain('<p class="red">? Какой порог?</p>');
    expect(r).not.toContain('<p class="red">? Тойто');
  });
  it("a line «Ждёт: Юра …» is red and brings the button, in the order and on Hold", async () => {
    look();
    expect(await opened("word")).toContain(BUTTON);
    expect(row("word")).toContain('<span class="red">Word</span>');
    expect(row("word")).toContain('<p class="red">? Ждёт: Юра, какой порог брать</p>');
    look([], ["word"]);
    expect(row("word")).toContain(BUTTON);
    expect(row("word").split("Ждёт: Юра, какой порог брать")).toHaveLength(2);
  });
  it("an open question of the task brings the button, in the order and on Hold; with none there is no button", async () => {
    look();
    expect(await opened("open")).not.toContain(BUTTON);
    look([{ ...QUESTION, title: "Open" }]);
    expect(await opened("open")).toContain(BUTTON);
    expect(await opened("none")).not.toContain(BUTTON);
    look([{ ...QUESTION, title: "Open" }], ["open", "peer"]);
    expect(await opened("open")).toContain(BUTTON);
    const held = await opened("peer");
    expect(held).not.toContain(BUTTON);
    expect(held).toContain("Ждёт: Тойто — две правки цены");
  });
});
