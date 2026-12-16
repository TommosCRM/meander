import { expect, it } from "bun:test";

// The phone app draws what the pane draws (Yura, 16 Dec 2026, 13:25 and 18:06): a task whose id is in «paused» stands in
// the group «Hold», under the approved list, with its first «Ждёт: …» line and «Запуск»; a row of the order says «Hold».
// web/app.ts runs in a browser; here it runs against a stand-in of the few browser objects it touches.
type Handler = (e: unknown) => unknown;
const root = { innerHTML: "", click: null as Handler | null, addEventListener(_: string, f: Handler) { this.click = f; } };
let stream: { onmessage?: (m: { data: string }) => void } = {};
const g = globalThis as Record<string, unknown>;
Object.assign(g, {
  document: { getElementById: () => root },
  window: {},
  navigator: {},
  EventSource: class { constructor() { stream = this as typeof stream; } },
});
const realInterval = g.setInterval;
g.setInterval = () => 0;
await import("../web/app.ts");
g.setInterval = realInterval;

const press = async (act: string, id: string) => { await root.click!({ target: { closest: () => ({ dataset: { act, id }, disabled: false }) } }); };
const task = (id: string, title: string, status: string, left: string[] = []) => ({ id, title, status, note: "", source: "", explain: "", check: "", asks: [], steps: [], prs: [], left });
const view = {
  tasks: [task("a", "Alpha", "running"), task("c", "Casa", "blocked", ["Фронт: строки", "Ждёт: Wintermute — её форма"]), task("e", "Outreach", "blocked", ["Ждёт: прогрев ящика"]), task("d", "Delta", "new")],
  words: { approved: ["a", "c"], paused: ["c", "e"], started: [], checked: [], declined: [] },
  live: { at: "", error: "", tasks: {} }, error: "", conflicts: [],
};

it("Hold stands under the approved list: its rows carry no number, say what they wait for and offer «Запуск»", () => {
  stream.onmessage!({ data: JSON.stringify(view) });
  const h = root.innerHTML;
  const at = (s: string) => h.indexOf(s);
  expect(at("<h2>Утверждено (1)</h2>")).toBeGreaterThan(-1);
  expect(at("<h2>Hold (2)</h2>")).toBeGreaterThan(at("<h2>Утверждено (1)</h2>"));
  expect(at("<h2>Ждёт вашего утверждения (1)</h2>")).toBeGreaterThan(at("<h2>Hold (2)</h2>"));
  const hold = h.slice(at("<h2>Hold (2)</h2>"), at("<h2>Ждёт вашего утверждения"));
  expect(hold).toContain("Ждёт: Wintermute — её форма");
  expect(hold).toContain("Ждёт: прогрев ящика");
  expect(hold).not.toContain("Фронт: строки");
  expect(hold).toContain('data-act="start" data-id="c">Запуск</button>');
  expect(hold).toContain('data-act="start" data-id="e">Запуск</button>');
  expect(hold).not.toMatch(/\d\. /);
  expect(h).not.toContain("2. ");
  expect(h).not.toContain("⏸");
});

it("an opened row of the order offers «Hold», never «Пауза»; an opened row in Hold offers no approval and no order", async () => {
  await press("open", "a");
  expect(root.innerHTML).toContain('data-act="pause" data-id="a">Hold</button>');
  expect(root.innerHTML).not.toContain("Пауза");
  await press("open", "e");
  const hold = root.innerHTML.slice(root.innerHTML.indexOf("<h2>Hold"), root.innerHTML.indexOf("<h2>Ждёт вашего"));
  for (const act of ["approve", "decline", "up", "down", "drop", "pause"]) expect(hold).not.toContain('data-act="' + act + '"');
});
