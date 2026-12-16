// «План Tommos» on the phone: the pane's sections, rows and buttons, drawn from the look the server sends by SSE.
import { canDecline, sectionsOf, whatItWaitsFor, type Live, type Step, type Task, type Words } from "../src/plan";

type View = { tasks: Task[]; words: Words; live: Live; error: string; conflicts: string[] };
let view: View | null = null, chosen = "", told = "", beat = 0, saying = "";
const root = document.getElementById("app")!;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const SPIN = ["◐", "◓", "◑", "◒"];
const STALE_MS = 60000;

function draw() {
  if (!view) return;
  const v = view, w = v.words, l = v.live;
  const byId = new Map(v.tasks.map((t) => [t.id, t]));
  const s = sectionsOf(v.tasks, w);
  const number = new Map(s.ok.map((id, i) => [id, i + 1]));
  const turn = new Set(s.turn), declined = new Set(s.declined), held = new Set(s.hold);
  const stale = l.at !== "" && Date.now() - Date.parse(l.at) > STALE_MS;
  const stateOf = (t: Task) => {
    if (l.box?.stopped.some((x) => x.task === t.id)) return { mark: "↓", ink: "magenta" };
    if (l.tasks[t.id]?.working) return { mark: SPIN[beat % 4]!, ink: "green" };
    if (turn.has(t.id)) return { mark: "…", ink: "yellow" };
    return { mark: "·", ink: "dim" };
  };
  const inkOf = (x: Step) => (x.done ? "green" : x.red ? "red" : x.runs ? "cyan" : x.waits ? "yellow" : "dim");
  const cellOf = (x: Step) => (x.done ? "█" : x.runs ? (beat % 2 ? "▓" : "▒") : x.red ? "█" : x.waits ? "…" : "░");
  const button = (label: string, act: string, id: string, cls = "") => `<button class="act ${cls}" data-act="${act}" data-id="${esc(id)}">${label}</button>`;

  const row = (t: Task) => {
    const mine = number.has(t.id);
    const steps = l.tasks[t.id]?.steps.length ? l.tasks[t.id]!.steps : t.steps;
    const st = mine ? stateOf(t) : null;
    const lead = mine ? number.get(t.id) + ". " : held.has(t.id) ? "" : t.status === "done" ? (w.checked.includes(t.id) ? "✓ " : "○ ") : "? ";
    let h = `<div class="row${chosen === t.id ? " open" : ""}"><button class="head" data-act="open" data-id="${esc(t.id)}">${lead}${st ? `<span class="${st.ink}">${st.mark}</span> ` : ""}<span class="${t.asks.length ? "red" : ""}">${esc(t.title)}</span>${t.prs.length ? ` <span class="dim">${t.prs.map((n) => "#" + n).join(" ")}</span>` : ""}</button>`;
    // A row in Hold says what it waits for and offers «Запуск», which takes it back into the order (Yura, 16 Dec 2026).
    if (held.has(t.id)) {
      const waits = whatItWaitsFor(t);
      if (waits) h += `<p class="dim">${esc(waits)}</p>`;
      h += `<div class="acts">${button("Запуск", "start", t.id)}</div>`;
    }
    if (mine && steps.length) h += `<div class="bar">${steps.map((x) => `<span class="${inkOf(x)}">${cellOf(x)}</span>`).join("")} <span>${steps.filter((x) => x.done).length}/${steps.length}</span></div>`;
    if (chosen === t.id) {
      h += '<div class="body">';
      if (t.note) h += `<p>${esc(t.note)}</p>`;
      for (const a of t.asks) h += `<p class="red">? ${esc(a)}</p>`;
      for (const x of steps) h += `<p class="${inkOf(x)}">${x.done ? "✓ " : x.runs ? "▶ " : x.red ? "✗ " : x.waits ? "… " : "· "}${esc(x.label)}</p>`;
      if (t.source) h += `<p class="dim">${esc(t.source)}</p>`;
      if (t.status !== "done" && told === t.id) h += (t.explain || "Пояснения ещё нет.").split("\n").map((x) => `<p class="cyan">${esc(x)}</p>`).join("");
      if (t.status === "done" && told === t.id) h += (t.check || "Как проверить, ещё не написано.").split("\n").map((x) => `<p class="cyan">${esc(x)}</p>`).join("");
      const b: string[] = [];
      if (t.status === "done" && !w.checked.includes(t.id)) {
        if (told !== t.id) b.push(button("Как проверить", "tell", t.id));
        b.push(button("Проверил = работает", "works", t.id, "primary"));
      }
      if (declined.has(t.id)) b.push(button("Вернуть", "restore", t.id));
      if (t.status !== "done" && held.has(t.id)) {
        if (told !== t.id) b.push(button("Пояснить понятно", "tell", t.id));
        if (told === t.id) b.push(button("Всё равно непонятно", "unclear", t.id));
        if (t.asks.length) b.push(button("Задать вопрос", "ask", t.id));
      } else if (t.status !== "done") {
        if (told !== t.id) b.push(button("Пояснить понятно", "tell", t.id));
        if (told === t.id) b.push(button("Всё равно непонятно", "unclear", t.id));
        if (t.asks.length) b.push(button("Задать вопрос", "ask", t.id));
        if (mine && turn.has(t.id)) b.push(button("Hold", "pause", t.id));
        if (mine && !turn.has(t.id)) b.push(button("Запуск", "start", t.id));
        if (!mine) b.push(button("Утвердить", "approve", t.id, "primary"));
        if ((number.get(t.id) ?? 1) > 1) b.push(button("Выше", "up", t.id));
        if (mine && number.get(t.id)! < s.ok.length) b.push(button("Ниже", "down", t.id));
        if (mine) b.push(button("Снять", "drop", t.id));
        if (canDecline(t, w)) b.push(button("Отказ", "decline", t.id));
      }
      if (b.length) h += `<div class="acts">${b.join("")}</div>`;
      h += "</div>";
    }
    return h + "</div>";
  };

  let h = "";
  if (v.error) h += `<p class="red">${esc(v.error)}</p>`;
  if (l.error) h += `<p class="red">${esc(l.error)}</p>`;
  if (stale) h += '<p class="red">Живые данные старше минуты.</p>';
  if (saying) h += `<p class="red">${esc(saying)}</p>`;
  if (l.box) {
    const pct = Math.max(0, Math.min(100, l.box.busy1)), ink = pct > 80 ? "red" : pct < 50 ? "green" : "yellow";
    h += `<div class="cpu"><b>CPU</b><span class="meter"><span class="fill bg-${ink}" style="width:${pct}%"></span></span><span class="${ink}">${pct}%</span></div>`;
  }
  const section = (title: string, ids: string[], empty = "") => `<h2>${title} (${ids.length})</h2>` + (ids.length ? ids.map((id) => row(byId.get(id)!)).join("") : empty ? `<p class="dim">${empty}</p>` : "");
  h += section("Утверждено", s.ok, "Пока ничего. Нажмите задачу, потом «Утвердить».");
  h += section("Hold", s.hold);
  h += section("Ждёт вашего утверждения", s.waits);
  h += section("Готово, проверяй", s.ready);
  h += section("Завершено", s.done);
  if (s.declined.length) h += section("Отказано", s.declined);
  if ("PushManager" in window && "serviceWorker" in navigator && Notification.permission !== "granted") h += '<p><button class="act" data-act="push" data-id="">Включить уведомления</button></p>';
  root.innerHTML = h;
}

async function post(path: string, body: unknown) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (r.status === 401) location.replace("/signin");
  const j = await r.json().catch(() => ({}));
  saying = r.ok ? "" : "Не записано: " + (j.error ?? r.status);
}

root.addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement).closest("button[data-act]") as HTMLButtonElement | null;
  if (!b) return;
  const act = b.dataset.act!, id = b.dataset.id!;
  if (act === "open") { chosen = chosen === id ? "" : id; draw(); return; }
  if (act === "tell") { told = id; draw(); return; }
  if (act === "push") { await turnOnPush(); draw(); return; }
  b.disabled = true;
  if (act === "unclear" || act === "ask") await post("/api/say", { kind: act, id });
  else await post("/api/press", { kind: act, id });
  draw();
});

async function turnOnPush() {
  try {
    const reg = await navigator.serviceWorker.register("/sw.js");
    if ((await Notification.requestPermission()) !== "granted") { saying = "Уведомления не разрешены."; return; }
    const { key } = await (await fetch("/api/push/key")).json();
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await post("/api/push/subscribe", sub.toJSON());
  } catch (e) { saying = "Уведомления не включены: " + String(e).slice(0, 120); }
}

function listen() {
  const es = new EventSource("/events");
  es.onmessage = (m) => { view = JSON.parse(m.data); draw(); };
  es.onerror = async () => { const r = await fetch("/api/state"); if (r.status === 401) { es.close(); location.replace("/signin"); } };
}
listen();
setInterval(() => { beat++; draw(); }, 1000);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
