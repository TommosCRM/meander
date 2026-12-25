import { expect, it } from "bun:test";

// TOM-53: Meander UI is a thin remote control. Frozen tasks.json rows and backlog sections
// are never rendered; the live backlog lives in Linear. Default landing view is «Пульт» (waiting).
type Handler = (e: unknown) => unknown;
const root = { innerHTML: "", click: null as Handler | null, addEventListener(_: string, f: Handler) { this.click = f; } };
const asking = { innerHTML: "", addEventListener() {} };
const shipNow = { innerHTML: "", addEventListener() {} };
let stream: { onmessage?: (m: { data: string }) => void } = {};
const g = globalThis as Record<string, unknown>;
Object.assign(g, {
  document: { getElementById: (id: string) => (id === "questions" ? asking : id === "ship-now" ? shipNow : root) },
  window: {},
  navigator: {},
  EventSource: class { constructor() { stream = this as typeof stream; } },
});
const realInterval = g.setInterval;
g.setInterval = () => 0;
await import("../web/app.ts?remote-only" as string);
g.setInterval = realInterval;

const press = async (act: string, id: string) => { await root.click!({ target: { closest: () => ({ dataset: { act, id }, disabled: false }) } }); };
const task = (id: string, title: string, status: string, asks: string[] = [], left: string[] = []) =>
  ({ id, title, status, note: "", source: "", explain: "", check: "", asks, steps: [], prs: [], left });
const view = {
  tasks: [
    task("TOM-51", "Frozen TOM-51 task", "running", ["Old frozen ask?"]),
    task("TOM-3", "Frozen TOM-3 task", "blocked", [], ["Ждёт: Wintermute — её форма"]),
    task("TOM-4", "Frozen TOM-4 task", "new"),
    task("TOM-7", "Frozen TOM-7 task", "done"),
  ],
  words: { approved: ["TOM-51", "TOM-3"], paused: ["TOM-3"], started: [], checked: [], declined: [] },
  live: {
    at: new Date().toISOString(),
    error: "",
    tasks: {},
    box: { at: new Date().toISOString(), busy1: 24, busy3: 22, load: 1.5, cores: 8, verdict: "ядра свободны", stopped: [] },
  },
  error: "",
  conflicts: [],
  questions: [],
  shipNow: [],
  gatesPrs: [],
  hosts: [
    {
      host: "hetzner",
      ts: Date.now(),
      ok: true,
      error: null,
      cores: 8,
      cpu_pct: 24,
      cpu_avg3_pct: 22,
      load1: 1.5,
      load5: 1.4,
      psi_cpu_some: 1,
      psi_mem_some: 0,
      ram_total_mb: 64_000,
      ram_avail_mb: 42_000,
      swap_total_mb: 16_000,
      swap_used_mb: 1_000,
      disk_free_gb: 120,
      gates_running: false,
      slots_total: 4,
      slots_busy: 0,
      verdict: "ядра свободны",
      pressure: "ok",
      hogs: [],
    },
  ],
  events: [{ id: 1, ts: Date.now(), kind: "daemon_start", task_id: null, host: "hetzner", actor: "meander-v2", summary: "Meander started" }],
};

it("never renders frozen tasks.json rows or backlog sections, and does not count frozen asks in waiting badge", () => {
  stream.onmessage!({ data: JSON.stringify(view) });
  const h = root.innerHTML;
  for (const stale of ["TOM-51", "TOM-3", "TOM-4", "TOM-7", "Frozen TOM-51", "Утверждено", "Hold (", "Ждёт вашего утверждения", "Готово, проверяй", "Завершено", "Отказано", "Очередь", "Ждёт Юрия"]) {
    expect(h).not.toContain(stale);
  }
});

it("lands on Пульт with prominent 1-tap Linear link, empty waiting card, and hardware summary", () => {
  stream.onmessage!({ data: JSON.stringify(view) });
  const h = root.innerHTML;
  expect(h).toContain('href="https://linear.app/tommos/team/TOM/active"');
  expect(h).toContain("Живой бэклог — в Linear");
  expect(h).toContain('class="tab active" data-act="tab" data-id="waiting">Пульт</button>');
  expect(h).toContain("Ничего не ждёт Юрия");
  expect(h).toContain("Hetzner");
  expect(h).toContain("ядра свободны");
});

it("switches cleanly between Серверы, Лента, and Пульт tabs", async () => {
  await press("tab", "servers");
  expect(root.innerHTML).toContain("HETZNER");
  expect(root.innerHTML).toContain("Замороженные cgroup");
  await press("tab", "feed");
  expect(root.innerHTML).toContain("Лента событий (1)");
  expect(root.innerHTML).toContain("Meander started");
  await press("tab", "waiting");
  expect(root.innerHTML).toContain("Ничего не ждёт Юрия");
});
