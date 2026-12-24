// Meander v2 PWA — real-time 4-tab view (Очередь / Сейчас / Серверы / Лента) over SSE.
import { LATE_MS, barOf, canDecline, hisAsks, hisWaits, othersAsks, sectionsOf, waitsForHim, whomItWaitsFor, type AnsweredQuestion, type AskedQuestion, type Live, type Step, type Task, type Words } from "../src/plan";
import { get as getPasskeyAssertion } from "./webauthn";
import { runShipNowPress, type ShownShipNowCard } from "./ship-now-verify";

type ShipNowItem = ShownShipNowCard;
type GatesPrItem = {
  number: number;
  repo: string;
  title: string;
  url: string;
  author: string;
  headSha: string;
  createdAt: string;
  updatedAt: string;
};

type MemHog = { pid: number; comm: string; rss_mb: number; swap_mb: number; cmd: string };
type HostMetric = {
  host: string;
  ts: number;
  ok: boolean;
  error: string | null;
  cores: number;
  cpu_pct: number;
  cpu_avg3_pct: number;
  load1: number;
  load5: number;
  psi_cpu_some: number | null;
  psi_mem_some: number | null;
  ram_total_mb: number;
  ram_avail_mb: number;
  swap_total_mb: number;
  swap_used_mb: number;
  disk_free_gb: number | null;
  gates_running: boolean;
  slots_total: number;
  slots_busy: number;
  verdict: string;
  pressure: "ok" | "cpu" | "ram" | "both" | "offline";
  hogs: MemHog[];
};
type Lease = {
  lease_id: string;
  task_id: string;
  worker_id: string;
  host: string;
  kind: string;
  label: string | null;
  started_at: number;
  heartbeat_at: number;
  expires_at: number;
};
type Slot = {
  slot_id: string;
  host: string;
  kind: string;
  task_id: string | null;
  worker_id: string | null;
  acquired_at: number;
  expires_at: number;
};
type EventItem = {
  id: number;
  ts: number;
  kind: string;
  task_id: string | null;
  host: string | null;
  actor: string | null;
  summary: string;
};
type FactItem = {
  key: string;
  source: string;
  observed_at: number | null;
  ttl_ms: number;
  status: "fresh" | "stale" | "unread";
  error: string | null;
};
type View = {
  version?: string;
  tasks: Task[];
  words: Words;
  live: Live;
  error: string;
  conflicts: string[];
  hosts?: HostMetric[];
  leases?: Lease[];
  slots?: Slot[];
  events?: EventItem[];
  facts?: FactItem[];
  questions?: AskedQuestion[];
  answered?: AnsweredQuestion[];
  questionsError?: string;
  awaited?: Record<string, string>;
  shipNow?: ShipNowItem[];
  shipNowError?: string;
  gatesPrs?: GatesPrItem[];
  gatesPrsError?: string;
};
type Tab = "queue" | "now" | "servers" | "feed";

let view: View | null = null;
let tab: Tab = "queue";
let chosen = "";
let told = "";
let beat = 0;
let saying = "";
const FOLD_KEY = "meander.folds";
const defaultFolds: Record<string, boolean> = {
  gatesPrs: true,
  answered: true,
  ok: true,
  hold: true,
  waits: true,
  ready: true,
  done: false,
  declined: false,
};
const loadFolds = (): Record<string, boolean> => {
  try {
    const raw = localStorage.getItem(FOLD_KEY);
    if (!raw) return { ...defaultFolds };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out = { ...defaultFolds };
    for (const k of Object.keys(defaultFolds)) {
      if (typeof parsed[k] === "boolean") out[k] = parsed[k];
    }
    return out;
  } catch {
    return { ...defaultFolds };
  }
};
const saveFolds = () => {
  try { localStorage.setItem(FOLD_KEY, JSON.stringify(foldsOpen)); } catch {}
};
const foldsOpen: Record<string, boolean> = loadFolds();
const root = document.getElementById("app")!;
const rawShipNowEl = document.getElementById("ship-now");
const shipNowEl = rawShipNowEl && rawShipNowEl !== root ? rawShipNowEl : null;
let drawnShipNow = "";
let shipNowBusy = "";
let shipNowMsg = "";
const drawnShipNowCards = new Map<string, ShipNowItem>();
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const SPIN = ["◐", "◓", "◑", "◒"];
const STALE_MS = 60_000;
const STALL_MS = 2 * 3600_000;
const stallInfo = (iso: string | undefined, now: number): { ageMs: number; stalled: boolean } => {
  const ts = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ts)) return { ageMs: 0, stalled: false };
  const ageMs = Math.max(0, now - ts);
  return { ageMs, stalled: ageMs >= STALL_MS };
};

const fmtAge = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.round(m / 60)}h`;
};
const fmtGb = (mb: number): string => (mb / 1024).toFixed(1);
const fmtTime = (ts: number): string => new Date(ts).toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
const pctColor = (pct: number) => (pct > 80 ? "red" : pct < 55 ? "green" : "yellow");
const ramColor = (availMb: number, psiMem: number | null) =>
  availMb < 8_192 || (psiMem !== null && psiMem >= 10) ? "red" : availMb < 16_384 ? "yellow" : "green";
const swapBarStyle = (swapPct: number, availMb: number, psiMem: number | null): { bar: string; txt: string; note: string } => {
  const realPressure = availMb < 16_384 || (psiMem !== null && psiMem >= 10);
  if (swapPct >= 90 && realPressure) return { bar: "bg-red", txt: "red", note: "" };
  if (swapPct >= 90) return { bar: "bg-muted-warn", txt: "yellow", note: " (холодный)" };
  if (swapPct >= 70) return { bar: "bg-yellow", txt: "yellow", note: "" };
  return { bar: "bg-green", txt: "dim", note: "" };
};

function drawHostMeters(host: HostMetric, showSwapNote = false): string {
  const cpuPct = Math.max(0, Math.min(100, host.cpu_pct));
  const cpuInk = host.gates_running ? "yellow" : pctColor(cpuPct);
  const ramUsedMb = Math.max(0, host.ram_total_mb - host.ram_avail_mb);
  const ramUsedPct = host.ram_total_mb > 0 ? Math.max(0, Math.min(100, Math.round((ramUsedMb / host.ram_total_mb) * 100))) : 0;
  const rInk = ramColor(host.ram_avail_mb, host.psi_mem_some);

  let h = `<div class="cpu"><span class="lbl">CPU</span><span class="meter"><span class="fill bg-${cpuInk}" style="width:${cpuPct}%"></span></span><span class="val ${cpuInk}">${host.gates_running ? "gates" : `${cpuPct}%`} · ${host.load1}/${host.cores}c</span></div>`;
  h += `<div class="cpu"><span class="lbl">RAM</span><span class="meter"><span class="fill bg-${rInk}" style="width:${ramUsedPct}%"></span></span><span class="val ${rInk}">free ${fmtGb(host.ram_avail_mb)}G</span></div>`;
  if (host.swap_total_mb > 0) {
    const swapPct = Math.max(0, Math.min(100, Math.round((host.swap_used_mb / host.swap_total_mb) * 100)));
    const sw = swapBarStyle(swapPct, host.ram_avail_mb, host.psi_mem_some);
    h += `<div class="cpu"><span class="lbl">SWP</span><span class="meter thin"><span class="fill ${sw.bar}" style="width:${swapPct}%"></span></span><span class="val ${sw.txt}">${fmtGb(host.swap_used_mb)}/${fmtGb(host.swap_total_mb)}G${showSwapNote ? sw.note : ""}</span></div>`;
  }
  return h;
}

function drawHeader(v: View, now: number): string {
  const hosts = v.hosts ?? [];
  const hetzner = hosts.find((h) => h.host === "hetzner");
  const oracle = hosts.find((h) => h.host === "oracle");
  const l = v.live;
  let h = '<div class="topbar"><div class="host-strip">';

  if (hetzner) {
    const memPsi = hetzner.psi_mem_some;
    const memCls = ramColor(hetzner.ram_avail_mb, memPsi) === "red" ? "bad" : ramColor(hetzner.ram_avail_mb, memPsi) === "yellow" ? "warn" : "ok";
    const badge = memPsi !== null && memPsi >= 1 ? `PSI mem ${memPsi}` : `slots ${hetzner.slots_busy}/${hetzner.slots_total}`;
    h += `<div class="host-box"><div class="host-box-head"><b>Hetzner</b><span class="chip ${memCls}">${esc(badge)}</span></div>${drawHostMeters(hetzner)}</div>`;
  } else if (l.box) {
    const pct = Math.max(0, Math.min(100, l.box.busy1));
    const ink = pctColor(pct);
    h += `<div class="host-box"><div class="cpu"><b>CPU</b><span class="meter"><span class="fill bg-${ink}" style="width:${pct}%"></span></span><span class="${ink}">${pct}%</span></div></div>`;
  }

  if (oracle) {
    if (oracle.ok) {
      const oCls = oracle.gates_running ? "warn" : ramColor(oracle.ram_avail_mb, oracle.psi_mem_some) === "red" ? "bad" : "ok";
      const oBadge = oracle.gates_running ? "gates priority" : `slots ${oracle.slots_busy}/${oracle.slots_total}`;
      h += `<div class="host-box"><div class="host-box-head"><b>Oracle</b><span class="chip ${oCls}">${esc(oBadge)}</span></div>${drawHostMeters(oracle)}</div>`;
    } else {
      h += `<div class="host-box"><div class="host-box-head"><b>Oracle</b><span class="chip bad">offline</span></div><div class="cpu"><span class="lbl">CPU</span><span class="meter"><span class="fill bg-dim" style="width:100%"></span></span><span class="val red">offline</span></div></div>`;
    }
  } else if (l.oracle) {
    const ok = l.oracle.ok;
    const pct = ok && l.oracle.load !== null ? Math.max(0, Math.min(100, Math.round((l.oracle.load / Math.max(1, l.oracle.cores)) * 100))) : 0;
    const ink = !ok ? "red" : l.oracle.gatesRunning ? "yellow" : pctColor(pct);
    h += `<div class="host-box"><div class="cpu"><b>Oracle</b><span class="meter"><span class="fill bg-${ink}" style="width:${ok ? pct : 100}%"></span></span><span class="${ink}">${ok ? `${l.oracle.load}/${l.oracle.cores}c` : "offline"}</span></div></div>`;
  }
  h += "</div>";

  const chips: string[] = [];
  const activeLeases = (v.leases ?? []).length;
  const activeSlots = (v.slots ?? []).length;
  chips.push(`<span class="chip">Leases ${activeLeases}</span>`);
  chips.push(`<span class="chip">Slots ${activeSlots}</span>`);
  const frozenCount = l.box?.stopped.length ?? 0;
  if (frozenCount > 0) chips.push(`<span class="chip warn">Frozen ${frozenCount}</span>`);
  const staleFacts = (v.facts ?? []).filter((f) => f.status !== "fresh");
  if (staleFacts.length > 0) chips.push(`<span class="chip bad">Stale/unread ${staleFacts.length}</span>`);
  const waitSources = [
    ...(v.questions ?? []).map((q) => stallInfo(q.at, now)),
    ...(v.gatesPrs ?? []).map((pr) => stallInfo(pr.createdAt, now)),
    ...(v.shipNow ?? []).map((s) => stallInfo(s.at, now)),
  ];
  const taskAskCount = v.tasks.filter((t) => t.status !== "done" && !v.words.declined.includes(t.id) && !(v.questions ?? []).some((q) => q.task === t.id) && waitsForHim(t, [])).length;
  const waitingTotal = waitSources.length + taskAskCount;
  const stalledCount = waitSources.filter((w) => w.stalled).length;
  if (waitingTotal > 0) chips.push(`<span class="chip warn">Ждёт Юрия ${waitingTotal}</span>`);
  if (stalledCount > 0) chips.push(`<span class="chip bad">Застряло &gt;2ч: ${stalledCount}</span>`);
  if (chips.length) h += `<div class="chips">${chips.join("")}</div>`;
  h += "</div>";

  // Explicit honesty banner (never hides stale/unread facts!)
  const problems: string[] = [];
  if (v.error) problems.push(v.error);
  if (l.error) problems.push(l.error);
  if (v.questionsError) problems.push(v.questionsError);
  if (v.gatesPrsError) problems.push(v.gatesPrsError);
  if (l.at && now - Date.parse(l.at) > STALE_MS) problems.push(`Живые данные старше минуты (${fmtAge(now - Date.parse(l.at))}).`);
  for (const f of staleFacts) {
    const age = f.observed_at ? fmtAge(now - f.observed_at) : "никогда";
    problems.push(`${f.key}: ${f.status} (${age})${f.error ? " — " + f.error : ""}`);
  }
  if (problems.length) h += `<div class="honesty">${problems.map((p) => `<div>• ${esc(p)}</div>`).join("")}</div>`;
  if (saying) h += `<p class="red">${esc(saying)}</p>`;

  const tabBtn = (id: Tab, label: string, count?: number) =>
    `<button class="tab${tab === id ? " active" : ""}" data-act="tab" data-id="${id}">${label}${count !== undefined ? `<span class="badge">${count}</span>` : ""}</button>`;
  h += `<nav class="tabs">${tabBtn("queue", "Очередь")}${tabBtn("now", "Сейчас", activeLeases || undefined)}${tabBtn("servers", "Серверы")}${tabBtn("feed", "Лента")}</nav>`;
  return h;
}

function drawLeasesAndSlots(v: View, now: number, compact = false): string {
  const leases = v.leases ?? [];
  const slots = v.slots ?? [];
  if (compact && !leases.length && !slots.length) return "";
  let h = `<div class="live-strip">`;
  if (compact) h += `<b>Активно сейчас:</b> `;
  if (!leases.length && !slots.length) {
    h += `<p class="dim">Нет активных lease или тяжёлых слотов.</p>`;
  } else {
    if (compact) {
      const parts = [
        ...leases.map((x) => `${esc(x.task_id)}:${esc(x.kind)}@${esc(x.host)} (TTL ${fmtAge(x.expires_at - now)})`),
        ...slots.map((s) => `slot:${esc(s.kind)}@${esc(s.host)}`),
      ];
      h += `<span>${parts.join(" · ")}</span>`;
    } else {
      if (leases.length) {
        h += `<h3>Живые leases (${leases.length})</h3>`;
        for (const x of leases) {
          h += `<div class="lease-row"><span class="kind-pill ok">${esc(x.kind)}</span><b>${esc(x.task_id)}</b><span class="dim">${esc(x.worker_id)} @ ${esc(x.host)}</span>${x.label ? `<span>${esc(x.label)}</span>` : ""}<span class="dim">идёт ${fmtAge(now - x.started_at)} · TTL ${fmtAge(x.expires_at - now)}</span></div>`;
        }
      }
      if (slots.length) {
        h += `<h3>Занятые слоты (${slots.length})</h3>`;
        for (const s of slots) {
          h += `<div class="lease-row"><span class="kind-pill">${esc(s.kind)}</span><b>${esc(s.host)}</b><span class="dim">${esc(s.task_id ?? "—")} (${esc(s.worker_id ?? "cli")})</span><span class="dim">TTL ${fmtAge(s.expires_at - now)}</span></div>`;
        }
      }
    }
  }
  return h + "</div>";
}

function drawTaskRow(t: Task, v: View, s: ReturnType<typeof sectionsOf>, number: Map<string, number>, turn: Set<string>, held: Set<string>, declined: Set<string>): string {
  const w = v.words, l = v.live;
  const mine = number.has(t.id);
  const steps = l.tasks[t.id]?.steps.length ? l.tasks[t.id]!.steps : t.steps;
  const stateOf = () => {
    if (l.box?.stopped.some((x) => x.task === t.id)) return { mark: "↓", ink: "magenta" };
    if (l.tasks[t.id]?.working) return { mark: SPIN[beat % 4]!, ink: "green" };
    if ((v.leases ?? []).some((x) => x.task_id === t.id)) return { mark: SPIN[beat % 4]!, ink: "cyan" };
    if (turn.has(t.id)) return { mark: "…", ink: "yellow" };
    return { mark: "·", ink: "dim" };
  };
  const inkOf = (x: Step) => (x.done ? "green" : x.red ? "red" : x.runs ? "cyan" : x.waits ? "yellow" : "dim");
  const cellOf = (x: Step) => (x.done ? "█" : x.runs ? (beat % 2 ? "▓" : "▒") : x.red ? "█" : x.waits ? "…" : "░");
  const button = (label: string, act: string, id: string, cls = "") => `<button class="act ${cls}" data-act="${act}" data-id="${esc(id)}">${label}</button>`;

  const asksHim = waitsForHim(t, v.questions);
  const openQ = v.questions?.find((q) => q.task === t.id);
  const qStall = openQ ? stallInfo(openQ.at, Date.now()) : { ageMs: 0, stalled: false };
  const question = openQ ? button("Ответить на вопрос", "answer-it", t.id, "primary") : button("Задать вопрос", "ask", t.id);
  // A task on Hold, and a blocked one that waits for nothing of his, says whom it waits for.
  const waitsFor = t.status !== "done" && (held.has(t.id) || (t.status === "blocked" && !asksHim)) ? whomItWaitsFor(t) : "";
  const st = mine ? stateOf() : null;
  const lead = mine ? number.get(t.id) + ". " : held.has(t.id) ? "" : t.status === "done" ? (w.checked.includes(t.id) ? "✓ " : "○ ") : "? ";
  let h = `<div class="row${chosen === t.id ? " open" : ""}${qStall.stalled ? " stalled" : ""}"><button class="head" data-act="open" data-id="${esc(t.id)}">${lead}${st ? `<span class="${st.ink}">${st.mark}</span> ` : ""}<span class="${asksHim ? "red" : ""}">${esc(t.title)}</span>${t.prs.length ? ` <span class="dim">${t.prs.map((n) => "#" + n).join(" ")}</span>` : ""}${qStall.stalled ? ` <span class="chip bad stall-badge">Застряло ${fmtAge(qStall.ageMs)}</span>` : ""}</button>`;

  if (waitsFor) h += `<p class="dim">${esc(waitsFor)}</p>`;
  if (held.has(t.id)) {
    h += `<div class="acts">${button("Запуск", "start", t.id)}</div>`;
  }
  const barSteps = t.plan ? steps.filter((x) => t.plan!.labels.includes(x.label)) : steps;
  if (mine && barSteps.length) h += `<div class="bar">${barSteps.map((x) => `<span class="${inkOf(x)}">${cellOf(x)}</span>`).join("")} <span>${esc(barOf(steps, t.plan))}</span></div>`;
  if (chosen === t.id) {
    h += '<div class="body">';
    if (t.note) h += `<p>${esc(t.note)}</p>`;
    for (const a of [...hisAsks(t), ...hisWaits(t).filter((s) => s !== waitsFor)]) h += `<p class="red">? ${esc(a)}</p>`;
    for (const a of othersAsks(t)) if (a !== waitsFor) h += `<p class="yellow">… ${esc(a)}</p>`;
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
      if (asksHim) b.push(question);
    } else if (t.status !== "done") {
      if (told !== t.id) b.push(button("Пояснить понятно", "tell", t.id));
      if (told === t.id) b.push(button("Всё равно непонятно", "unclear", t.id));
      if (asksHim) b.push(question);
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
}

function drawServers(v: View, now: number): string {
  const hosts = v.hosts ?? [];
  let h = '<div class="cards">';
  for (const host of hosts) {
    const badgeCls = !host.ok ? "bad" : host.pressure === "ok" ? "ok" : "warn";
    h += `<div class="card"><div class="card-head"><b>${esc(host.host.toUpperCase())}</b><span class="chip ${badgeCls}">${esc(host.ok ? host.pressure : "offline")}</span></div>`;
    if (!host.ok) {
      h += `<p class="red">${esc(host.error || "Не отвечает")}</p><p class="dim">Последний снимок: ${fmtAge(now - host.ts)} назад</p>`;
    } else {
      h += `<p class="dim">${esc(host.verdict)}</p><div class="card-meters">${drawHostMeters(host, true)}</div><div class="kv">`;
      h += `<span class="k">CPU (1m / 3m)</span><span>${host.cpu_pct}% / ${host.cpu_avg3_pct}%</span>`;
      h += `<span class="k">Load (1m / 5m)</span><span>${host.load1} / ${host.load5} (${host.cores} cores)</span>`;
      h += `<span class="k">PSI (cpu / mem)</span><span>${host.psi_cpu_some ?? "—"} / ${host.psi_mem_some ?? "—"}</span>`;
      h += `<span class="k">RAM free</span><span>${fmtGb(host.ram_avail_mb)} / ${fmtGb(host.ram_total_mb)} GiB</span>`;
      const sPct = host.swap_total_mb > 0 ? Math.round((host.swap_used_mb / host.swap_total_mb) * 100) : 0;
      const sStyle = swapBarStyle(sPct, host.ram_avail_mb, host.psi_mem_some);
      h += `<span class="k">Swap used</span><span class="${sStyle.txt}">${fmtGb(host.swap_used_mb)} / ${fmtGb(host.swap_total_mb)} GiB${sStyle.note}</span>`;
      h += `<span class="k">Disk free</span><span>${host.disk_free_gb ?? "—"} GiB</span>`;
      h += `<span class="k">Slots</span><span>${host.slots_busy} / ${host.slots_total}${host.gates_running ? " · gates priority" : ""}</span>`;
      h += `<span class="k">Updated</span><span>${fmtAge(now - host.ts)} ago</span>`;
      h += `</div>`;
      if (host.hogs?.length) {
        h += `<h3>Top Memory / Swap consumers</h3>`;
        for (const hog of host.hogs) {
          h += `<div class="hog"><span class="cmd">${esc(hog.comm)} (${hog.pid})</span><span>${hog.rss_mb}M RSS${hog.swap_mb ? ` / ${hog.swap_mb}M SW` : ""}</span></div>`;
        }
      }
    }
    h += "</div>";
  }
  if (!hosts.length) h += `<div class="card"><p class="dim">Метрики хостов ещё не собраны.</p></div>`;
  h += "</div>";

  const stopped = v.live.box?.stopped ?? [];
  h += `<h2>Замороженные cgroup (${stopped.length})</h2>`;
  if (!stopped.length) h += `<p class="dim">Ничего не заморожено (анти-трэш Governor: порог ≥ 75% busy3).</p>`;
  else {
    for (const st of stopped) {
      h += `<div class="lease-row"><span class="kind-pill warn">${esc(st.why ?? "cpu")}</span><b>${esc(st.title)}</b><span class="dim">с ${esc(st.since)}</span></div>`;
    }
  }
  const facts = v.facts ?? [];
  if (facts.length) {
    h += `<h2>Честность источников (${facts.length})</h2>`;
    for (const f of facts) {
      const cls = f.status === "fresh" ? "ok" : f.status === "stale" ? "warn" : "bad";
      const age = f.observed_at ? fmtAge(now - f.observed_at) : "никогда";
      h += `<div class="lease-row"><span class="kind-pill ${cls}">${esc(f.status)}</span><b>${esc(f.key)}</b><span class="dim">${esc(f.source)} · ${age}${f.error ? " · " + esc(f.error) : ""}</span></div>`;
    }
  }
  return h;
}

function drawFeed(v: View): string {
  const events = v.events ?? [];
  let h = `<h2>Лента событий (${events.length})</h2>`;
  if (!events.length) return h + `<p class="dim">Событий пока нет.</p>`;
  for (const e of events) {
    const cls = e.kind.includes("expired") || e.kind.includes("denied") || e.kind.includes("freeze") ? "warn" : e.kind.includes("offline") ? "bad" : "ok";
    h += `<div class="event-row"><span class="ts">${fmtTime(e.ts)}</span><span class="kind-pill ${cls}">${esc(e.kind)}</span>${e.task_id ? `<b>${esc(e.task_id)}</b>` : ""}<span>${esc(e.summary)}</span></div>`;
  }
  return h;
}

// ---- The lead's question (Yura, 23 Dec 2026), above everything. It stands in its own element, drawn again only when it
// changes: the rest is drawn every second, and a field drawn again loses its keyboard. ----
const asking = document.getElementById("questions")!;
const OWN = "own";
let asked = new URLSearchParams(globalThis.location?.search ?? "").get("q") ?? "";
let choice = ""; // "" nothing yet, the index of an option, or OWN
let ownWords = "";
let sending = false;
let refused = "";
let drawnQuestion = "";

/** A press of «Задать вопрос» on its way to the server: the phone says at once what happens. */
const pressing: Record<string, string> = {};
/** One place for the question and for the wait of it: the questions that stand, then the tasks whose question the lead writes now. */
type Card = { id: string; title: string; question?: AskedQuestion; pressedAt?: string };
function theCards(): Card[] {
  const stand = view?.questions ?? [];
  const waits = Object.entries({ ...view?.awaited, ...pressing }).filter(([id]) => !stand.some((q) => q.task === id));
  return [...stand.map((question) => ({ id: question.id, title: question.title, question })), ...waits.map(([id, pressedAt]) => ({ id, title: view!.tasks.find((t) => t.id === id)?.title ?? id, pressedAt }))];
}
const theCard = (all = theCards()): Card | undefined => all.find((c) => c.id === asked) ?? all[0];
/** Brings a card up at the place of the questions, on top of the page. */
function open(id: string) {
  if (id !== asked) { asked = id; choice = ownWords = ""; }
  drawQuestion();
  window.scrollTo?.(0, 0);
}
function refuse(words: string) {
  refused = words;
  if (words) setTimeout(() => { if (refused === words) { refused = ""; drawQuestion(); } }, 10_000);
}
/** «Задать вопрос»: the wait stands at once; the order goes to the lead once in three minutes. */
async function askTheLead(task: string) {
  const before = view?.awaited?.[task];
  refused = "";
  if (pressing[task] || (before && Date.now() - Date.parse(before) < LATE_MS)) return open(task);
  const at = new Date().toISOString();
  pressing[task] = at;
  open(task);
  let why: string;
  try { why = await post("/api/say", { kind: "ask", id: task }); } catch { why = "Не записано: нет связи. Нажми ещё раз."; }
  saying = "";
  delete pressing[task];
  if (why) refuse(why);
  else if (view) view.awaited = { ...view.awaited, [task]: at };
}
/** The question he waits for opens by itself, unless he has begun an answer to another one. */
function takeTheView(next: View) {
  const waited = theCards().filter((c) => c.pressedAt).map((c) => c.id);
  view = next;
  const came = view.questions?.find((q) => waited.includes(q.task));
  if (came && !choice && !sending) open(came.id);
}

function drawQuestion() {
  const all = theCards(), card = theCard(all), q = card?.question;
  if (card?.id !== asked) { asked = card?.id ?? ""; choice = ""; ownWords = ""; }
  const qStall = q ? stallInfo(q.at, Date.now()) : { ageMs: 0, stalled: false };
  let h = refused ? `<p class="red">${esc(refused)}</p>` : "";
  if (card) h += `<div class="card question${qStall.stalled ? " stalled" : ""}"><div class="card-head"><b>${esc(card.title)}</b>${qStall.stalled ? `<span class="chip bad stall-badge">Застряло ${fmtAge(qStall.ageMs)} (&gt;2ч)</span>` : ""}${all.length > 1 ? `<button class="act next" data-act="next" data-id="" aria-label="Следующий вопрос">${all.indexOf(card) + 1} из ${all.length} ›</button>` : ""}</div>`;
  if (card?.pressedAt) {
    const late = Date.now() - Date.parse(card.pressedAt) >= LATE_MS;
    h += `<p class="ask" role="status">${late ? "Вопрос ещё не готов: лид занят." : "Лид пишет вопрос. Он появится здесь."}</p>${late ? `<p class="dim">Ты нажал «Задать вопрос» в ${hourOf(card.pressedAt)}.</p>` : ""}</div>`;
  }
  if (q) {
    const option = (key: string, label: string, line: string) =>
      `<button class="option${choice === key ? " chosen" : ""}" role="radio" aria-checked="${choice === key}" data-act="choose" data-id="${key}"><b>${esc(label)}</b>${line ? `<span class="dim">${esc(line)}</span>` : ""}</button>`;
    h += q.situation.map((s) => `<p>${esc(s)}</p>`).join("");
    if (q.before) h += `<p class="dim">Ты решал раньше: ${esc(q.before.replace(/^ты решал раньше:\s*/i, ""))}</p>`;
    if (q.was && q.now) h += `<h3>Было</h3><p class="clause">${esc(q.was)}</p><h3>Стало</h3><p class="clause">${esc(q.now)}</p>`;
    h += `<p class="${q.desk ? "whole" : "ask"}">${esc(q.question)}</p><div role="radiogroup">${q.options.map((o, i) => option(String(i), o.label, o.description)).join("")}${option(OWN, "Свой ответ", "")}</div>`;
    if (choice === OWN) h += '<textarea id="own" rows="3" maxlength="2000" placeholder="Напиши ответ" aria-label="Свой ответ"></textarea>';
    h += '<div class="send"><button class="act primary" data-act="answer" data-id="">Ответить</button></div></div>';
  }
  if (h !== drawnQuestion) {
    const typing = document.activeElement?.id === "own";
    drawnQuestion = h;
    asking.innerHTML = h;
    const field = asking.querySelector?.("#own") as HTMLTextAreaElement | null;
    if (field) { field.value = ownWords; if (typing) field.focus(); }
  }
  const send = asking.querySelector?.('[data-act="answer"]') as HTMLButtonElement | null;
  if (send) send.disabled = sending || !choice || (choice === OWN && !ownWords.trim());
}

asking.oninput = (e) => { ownWords = (e.target as HTMLTextAreaElement).value; drawQuestion(); };
asking.onclick = async (e) => {
  const b = (e.target as HTMLElement).closest("button[data-act]") as HTMLButtonElement | null;
  const all = theCards(), card = theCard(all), q = card?.question;
  if (!b || !card || sending) return;
  const act = b.dataset.act;
  refused = "";
  if (act === "choose") {
    choice = b.dataset.id!;
    drawQuestion();
    if (choice === OWN) (asking.querySelector?.("#own") as HTMLElement | null)?.focus();
  } else if (act === "next") {
    open(all[(all.indexOf(card) + 1) % all.length]!.id);
  } else if (act === "answer" && choice && q) {
    const given = choice === OWN ? { words: ownWords } : { label: q.options[Number(choice)]!.label };
    sending = true;
    drawQuestion();
    try { refuse(await post("/api/answer", { id: q.id, ...given })); } catch { refuse("Не записано: нет связи. Ответ остался здесь."); }
    saying = "";
    sending = false;
    if (!refused) window.scrollTo?.(0, 0);
    draw();
  }
};

const hourOf = (at: string) => new Date(at).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
const drawAnswered = (all: AnsweredQuestion[]) =>
  all.map((a) => `<div class="row"><p><span class="dim">${hourOf(a.answeredAt)}</span> ${esc(a.question)}</p><p class="green">${esc(a.words ?? a.answer)}</p></div>`).join("");

function drawShipNow() {
  if (!shipNowEl) return;
  const items = view?.shipNow ?? [];
  const err = view?.shipNowError ?? "";
  let h = err ? `<p class="error">${esc(err)}</p>` : "";
  if (shipNowMsg) h += `<p class="error">${esc(shipNowMsg)}</p>`;
  for (const item of items) {
    const busy = shipNowBusy === item.id;
    const isProof = item.kind === "key_proof";
    const sStall = stallInfo(item.at, Date.now());
    const head = isProof ? "Проверка ключа телефона" : `Выпустить сейчас · PR #${item.pr}`;
    h += `<div class="card ship-now${sStall.stalled ? " stalled" : ""}"><div class="card-head"><b>${esc(head)}</b>${sStall.stalled ? `<span class="chip bad stall-badge">Застряло ${fmtAge(sStall.ageMs)} (&gt;2ч)</span>` : ""}${isProof ? "" : `<span class="dim mono">${esc(item.sha.slice(0, 9))}</span>`}</div>`;
    h += `<p><b>${esc(item.title)}</b></p>`;
    if (isProof) {
      h += `<p class="whole">${esc(item.reason)}</p><p class="dim">Одноразовая проверка ключа iPhone. Действует 5 минут.</p>`;
    } else {
      h += `<p class="dim">Что не прошло ревью:</p><p class="whole">${esc(item.reason)}</p>`;
      h += `<p class="dim">Тесты, типы и сборка остаются обязательными. Действует 2 часа только для этой версии.</p>`;
    }
    h += `<div class="acts"><button class="primary" data-ship-act="sign" data-id="${esc(item.id)}"${busy ? " disabled" : ""}>${busy ? "Подпись FaceID…" : isProof ? "Подтвердить ключ" : "Выпустить сейчас"}</button><button class="act" data-ship-act="cancel" data-id="${esc(item.id)}"${busy ? " disabled" : ""}>Не выпускать</button></div></div>`;
  }
  if (h !== drawnShipNow) {
    drawnShipNow = h;
    drawnShipNowCards.clear();
    for (const item of items) drawnShipNowCards.set(item.id, { ...item });
    shipNowEl.innerHTML = h;
  }
}

async function refreshStateAfterShipNowChange() {
  try {
    const r = await fetch("/api/state");
    if (r.status === 401) { location.replace("/signin"); return; }
    if (r.ok) takeTheView(await r.json());
  } catch {}
  drawnShipNow = "";
  drawShipNow();
}

if (shipNowEl) shipNowEl.onclick = async (e) => {
  const b = (e.target as HTMLElement).closest("button[data-ship-act]") as HTMLButtonElement | null;
  if (!b || shipNowBusy) return;
  const act = b.dataset.shipAct;
  const id = b.dataset.id;
  if (!id) return;
  // Capture the EXACT card drawn on screen at the moment of the tap BEFORE any redraw!
  const shownCard = drawnShipNowCards.get(id);
  shipNowMsg = "";
  shipNowBusy = id;
  drawShipNow();
  try {
    if (act === "cancel") {
      const r = await fetch("/api/ship-now/cancel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
      if (r.status === 401) { location.replace("/signin"); return; }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) shipNowMsg = "Не отменено: " + (j.error ?? r.status);
    } else if (act === "sign") {
      if (!shownCard) {
        shipNowMsg = "Запрос изменился. Прочитайте его ещё раз.";
        await refreshStateAfterShipNowChange();
        return;
      }
      await runShipNowPress({
        card: shownCard,
        requestOptions: async (reqId) => {
          const r1 = await fetch("/api/ship-now/options", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: reqId }) });
          if (r1.status === 401) { location.replace("/signin"); return { ok: false, status: 401, error: "Нужен вход." }; }
          const d1 = await r1.json().catch(() => ({}));
          return { ok: r1.ok, status: r1.status, payload: d1.payload, options: d1.options, error: d1.error };
        },
        runWebAuthn: (options) => getPasskeyAssertion(options as never),
        submitVerify: async (reqId, assertion) => {
          const r2 = await fetch("/api/ship-now/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: reqId, response: assertion }) });
          if (r2.status === 401) { location.replace("/signin"); return { ok: false, status: 401, error: "Нужен вход." }; }
          const d2 = await r2.json().catch(() => ({}));
          return { ok: r2.ok, status: r2.status, error: d2.error };
        },
        onChanged: async (message) => {
          shipNowMsg = message;
          await refreshStateAfterShipNowChange();
        },
        onError: (message) => {
          shipNowMsg = message;
        },
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    shipNowMsg = /cancel|abort|NotAllowed/i.test(msg) ? "Подпись отменена." : "Ошибка подписи: " + msg.slice(0, 140);
  } finally {
    shipNowBusy = "";
    drawShipNow();
  }
};

function drawGatesPrs(prs: GatesPrItem[], now: number): string {
  if (!prs.length) return "";
  const open = foldsOpen.gatesPrs ?? true;
  const rows = prs.map((pr) => {
    const { ageMs, stalled } = stallInfo(pr.createdAt, now);
    return `<div class="waiting-row${stalled ? " stalled" : ""}">` +
      `<div class="waiting-head"><span class="kind-pill ${stalled ? "bad" : "warn"}">gates PR #${pr.number}</span>` +
      `<a class="pr-link" href="${esc(pr.url)}" target="_blank" rel="noopener noreferrer">${esc(pr.title)}</a></div>` +
      `<div class="waiting-meta"><span class="dim">${esc(pr.author || "bot")} · ждёт ${fmtAge(ageMs)}</span>` +
      `${stalled ? `<span class="chip bad stall-badge">Застряло &gt;2ч</span>` : ""}` +
      `<a class="act link-btn" href="${esc(pr.url)}" target="_blank" rel="noopener noreferrer">Открыть PR ↗</a></div></div>`;
  }).join("");
  return `<details class="fold"${open ? " open" : ""} data-fold="gatesPrs"><summary><h2>Gates PR · Ждёт Approve (${prs.length})</h2></summary>${rows}</details>`;
}

function draw() {
  if (!view) return;
  drawShipNow();
  drawQuestion();
  const v = view, w = v.words;
  const now = Date.now();
  const byId = new Map(v.tasks.map((t) => [t.id, t]));
  const s = sectionsOf(v.tasks, w);
  const number = new Map(s.ok.map((id, i) => [id, i + 1]));
  const turn = new Set(s.turn), declined = new Set(s.declined), held = new Set(s.hold);

  let h = drawHeader(v, now);

  if (tab === "now") {
    h += drawLeasesAndSlots(v, now, false);
    const activeIds = s.ok.filter((id) => turn.has(id) || v.live.tasks[id]?.working || (v.leases ?? []).some((l) => l.task_id === id));
    h += `<h2>В работе / в очереди хода (${activeIds.length})</h2>`;
    h += activeIds.length
      ? activeIds.map((id) => drawTaskRow(byId.get(id)!, v, s, number, turn, held, declined)).join("")
      : `<p class="dim">Сейчас активных задач в ходу нет.</p>`;
  } else if (tab === "servers") {
    h += drawServers(v, now);
  } else if (tab === "feed") {
    h += drawFeed(v);
  } else {
    h += drawLeasesAndSlots(v, now, true);
    const section = (key: string, title: string, ids: string[], empty = "") => {
      const open = foldsOpen[key] ?? defaultFolds[key] ?? true;
      const body = ids.length
        ? ids.map((id) => drawTaskRow(byId.get(id)!, v, s, number, turn, held, declined)).join("")
        : empty ? `<p class="dim">${empty}</p>` : "";
      return `<details class="fold"${open ? " open" : ""} data-fold="${key}"><summary><h2>${title} (${ids.length})</h2></summary>${body}</details>`;
    };
    const answered = v.answered ?? [];
    const gatesPrs = v.gatesPrs ?? [];
    if (gatesPrs.length) h += drawGatesPrs(gatesPrs, now);
    if (answered.length) h += `<details class="fold"${foldsOpen.answered ? " open" : ""} data-fold="answered"><summary><h2>Отвечено (${answered.length})</h2></summary>${drawAnswered(answered)}</details>`;
    h += section("ok", "Утверждено", s.ok, "Пока ничего. Нажмите задачу, потом «Утвердить».");
    if (s.hold.length) h += section("hold", "Hold", s.hold);
    h += section("waits", "Ждёт вашего утверждения", s.waits);
    h += section("ready", "Готово, проверяй", s.ready);
    h += section("done", "Завершено", s.done);
    if (s.declined.length) h += section("declined", "Отказано", s.declined);
  }

  if ("PushManager" in window && "serviceWorker" in navigator && Notification.permission !== "granted") {
    h += '<p><button class="act" data-act="push" data-id="">Включить уведомления</button></p>';
  }
  root.innerHTML = h;
  root.querySelectorAll?.("details[data-fold]").forEach((el) => {
    const d = el as HTMLDetailsElement;
    const key = d.dataset.fold ?? "";
    if (!key) return;
    d.addEventListener("toggle", () => {
      foldsOpen[key] = d.open;
      saveFolds();
    });
  });
}

async function post(path: string, body: unknown): Promise<string> {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (r.status === 401) location.replace("/signin");
  const j = await r.json().catch(() => ({}));
  saying = r.ok ? "" : "Не записано: " + (j.error ?? r.status);
  return saying;
}

root.addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement).closest("button[data-act]") as HTMLButtonElement | null;
  if (!b) return;
  const act = b.dataset.act!, id = b.dataset.id!;
  if (act === "tab") { tab = id as Tab; draw(); return; }
  if (act === "open") { chosen = chosen === id ? "" : id; draw(); return; }
  if (act === "tell") { told = id; draw(); return; }
  if (act === "push") { await turnOnPush(); draw(); return; }
  if (act === "answer-it") { const q = view?.questions?.find((x) => x.task === id); if (q) open(q.id); return; }
  if (act === "ask") { await askTheLead(id); draw(); return; }
  b.disabled = true;
  if (act === "unclear") await post("/api/say", { kind: act, id });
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
  es.onmessage = (m) => { takeTheView(JSON.parse(m.data)); draw(); };
  es.onerror = async () => {
    const r = await fetch("/api/state");
    if (r.status === 401) { es.close(); location.replace("/signin"); }
  };
}
listen();
setInterval(() => { beat++; draw(); }, 1000);
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
  // A tap on the push of a question, with the app already open: that question comes up.
  navigator.serviceWorker.addEventListener("message", (e) => {
    const id = e.data?.question;
    if (typeof id !== "string") return;
    open(id);
  });
}
