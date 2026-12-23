import { expect, it } from "bun:test";

// The lead's question on the phone (Yura, 23 Dec 2026): one at a time, a tap chooses, «Ответить» sends. web/app.ts runs
// against a stand-in of the few browser objects it touches, as in the-phone-draws-hold.test.ts.
type El = { innerHTML: string; click?: (e: unknown) => unknown; onclick?: (e: unknown) => unknown; oninput?: (e: unknown) => unknown; addEventListener: (k: string, f: (e: unknown) => unknown) => void };
const el = (): El => ({ innerHTML: "", addEventListener(_, f) { this.click = f; } });
const root = el(), asking = el();
let stream: { onmessage?: (m: { data: string }) => void } = {};
const sent: { path: string; body: unknown }[] = [];
let reply = { ok: true, status: 200, json: async () => ({}) as unknown };
const g = globalThis as Record<string, unknown>;
const kept = { fetch: g.fetch, setInterval: g.setInterval };
Object.assign(g, {
  document: { getElementById: (id: string) => (id === "questions" ? asking : root) },
  window: {}, navigator: {},
  EventSource: class { constructor() { stream = this as typeof stream; } },
  fetch: async (path: string, o: { body: string }) => { sent.push({ path, body: JSON.parse(o.body) }); return reply; },
  setInterval: () => 0,
});
// Its own copy of the page: the other test of the page runs in the same process and holds the first.
await import("../web/app.ts?asks" as string);
g.setInterval = kept.setInterval;

const tap = (act: string, id = "") => asking.onclick!({ target: { closest: () => ({ dataset: { act, id } }) } });
const q = (n: number, over = {}) => ({ id: "q-" + n, at: "", title: "Задача " + n, header: "h", question: "Вопрос " + n + "?", situation: ["Факт <b>один</b>.", "Факт два."], options: [{ label: "Да (рекомендую)", description: "Меняет А." }, { label: "Нет", description: "Меняет Б." }], ...over });
const look = (questions: unknown[], answered: unknown[] = []) => stream.onmessage!({ data: JSON.stringify({ tasks: [], words: { approved: [], paused: [], started: [], checked: [], declined: [] }, live: { at: "", error: "", tasks: {} }, error: "", conflicts: [], questions, answered }) });

it("nothing stands when no question waits", () => {
  look([]);
  expect(asking.innerHTML).toBe("");
  expect(root.innerHTML).not.toContain("Отвечено");
});

it("one question at a time with its count, whole, each text as text", () => {
  look([q(1, { before: "10 декабря: «да»", was: "Old.", now: "New." }), q(2), q(3)]);
  const h = asking.innerHTML;
  for (const s of ["Задача 1", "1 из 3", "Факт &lt;b&gt;один&lt;/b&gt;.", "Ты решал раньше: 10 декабря: «да»", "Было", "Old.", "Стало", "New.", "Вопрос 1?", "Да (рекомендую)", "Меняет Б.", "Свой ответ", "Ответить"]) expect(h).toContain(s);
  expect(h).not.toContain("Вопрос 2?");
  expect(h).not.toContain("<textarea");
});

it("a tap chooses and sends nothing; «Ответить» sends the label", async () => {
  await tap("answer");
  await tap("choose", "1");
  expect(asking.innerHTML).toContain('aria-checked="true" data-act="choose" data-id="1"');
  expect(sent).toEqual([]);
  await tap("answer");
  expect(sent).toEqual([{ path: "/api/answer", body: { id: "q-1", label: "Нет" } }]);
});

it("the next question starts with no choice; his own words go as he typed them", async () => {
  look([q(2), q(3)]);
  expect(asking.innerHTML).toContain("1 из 2");
  expect(asking.innerHTML).not.toContain('aria-checked="true"');
  await tap("next");
  expect(asking.innerHTML).toContain("Вопрос 3?");
  await tap("choose", "own");
  expect(asking.innerHTML).toContain("<textarea");
  asking.oninput!({ target: { value: " Сам <решу> " } });
  await tap("answer");
  expect(sent.at(-1)).toEqual({ path: "/api/answer", body: { id: "q-3", words: " Сам <решу> " } });
});

it("a second device is told that the first answer stands, at the place of the question", async () => {
  reply = { ok: false, status: 409, json: async () => ({ error: "ответ уже дан в 14:52: «Да»." }) };
  await tap("answer");
  look([]);
  expect(asking.innerHTML).toContain("Не записано: ответ уже дан в 14:52: «Да».");
});

it("a question of the window stands whole, in its own lines", () => {
  look([q(9, { desk: true, situation: [], question: "Факт.\n\nБыло: <i>так</i>.\n\nБерём?" })]);
  expect(asking.innerHTML).toContain('<p class="whole">Факт.\n\nБыло: &lt;i&gt;так&lt;/i&gt;.\n\nБерём?</p>');
});

it("«Отвечено» shows the hour in London and his words, as text", () => {
  look([], [{ id: "q-3", question: "Вопрос 3?", answer: "Свой ответ", words: "Сам <решу>", answeredAt: "2026-07-23T14:52:00.000Z" }]);
  expect(root.innerHTML).toContain("Отвечено (1)");
  expect(root.innerHTML).toContain('15:52</span> Вопрос 3?');
  expect(root.innerHTML).toContain("Сам &lt;решу&gt;");
  g.fetch = kept.fetch;
});
