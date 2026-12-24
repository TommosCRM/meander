/**
 * Meander v2 daemon — single lightweight process replacing separate meander.service + meander-cores.service.
 *
 * Loops (none block HTTP/SSE):
 *   - 2s:  plan mtime sync + native Hetzner /proc metrics + expired lease/slot reaper
 *   - 5s:  anti-thrash Resource Governor (hysteresis + RAM/PSI + cooldowns; atomic legacy cores.json mirror)
 *   - 15s: Oracle SSH probe (host_metrics + facts honesty + atomic legacy oracle.json mirror)
 *   - 15s: top Hetzner memory/swap hogs scan
 *   - 15s: GitHub/record live sync via repo's own daemon/plan-live.mjs (25s timeout)
 *   - 60s: PR merge conflict check via GitHub GraphQL (explicit facts honesty)
 *   - 120s: `TommosCRM/gates` open PRs missing owner `APPROVED` review (`gh pr list`)
 *
 * Secrets (state.json passkeys/sessions/push, vapid.json, agent.token) stay in app/secrets/ (0700/0600).
 * SQLite database (meander.sqlite, WAL) lives in C.stateDir (~/.local/state/meander) alongside busy.json/where.json.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import * as webpush from "web-push";
import { theApp } from "./server";
import { theConfig, theWordsDir } from "./config";
import type { MemHog } from "./db";
import {
  aCpuReader, aMover, decideGovernor, factsOfProcess, freeOfThePause, holdTheBox, nextTurnFree, oracleRuns, overTheLimit, pauseGroupOf, probeOracleMetrics, readHetznerMetrics,
  reviewsByTask, sampleProcStat, scanHeavyProcessesForTask, scanTopMemoryHogs, standRuns, theBox, walksWithATurn, wentBack, whomToPause, type GovernorCandidate, type PressureState, type StoppedEntry,
} from "./governor";
import {
  evaluateHostAlerts, findRunawayProcesses, readOomKillCount, scanUserProcesses,
  sendTelegramAlert, stopProcessGroup, theRunsWorked, type GuardianState, type RunsBook,
} from "./memory-guardian";
import type { APush } from "./push-rule";
import { GATES_POLL_MS, GATES_REPO } from "./gates-prs";
import { theTurn } from "../../daemon/the-turn.mjs";
import { looseProcs, movesOf, ownerOf, placesOf, whereOf, worktreesOf } from "../../daemon/the-pause.mjs";

const APP_ROOT = join(import.meta.dir, "..");
const REPO_ROOT = join(APP_ROOT, "..");
const SECRETS = process.env.STATE_DIR ?? join(APP_ROOT, "secrets");
const C = theConfig();
const PLAN = process.env.PLAN_DIR ?? C.planDir;
const DATA_DIR = process.env.MEANDER_DATA_DIR ?? C.stateDir ?? SECRETS;
const REPO_DIR = C.repoDir ?? "/home/claude/projects/the-crm";
const ORIGIN = process.env.ORIGIN ?? C.origin;
const RP_ID = process.env.RP_ID ?? C.rpId;
const PORT = Number(process.env.PORT ?? 9350);
const DRY_GOVERNOR = process.env.MEANDER_CORES_DRY === "1";
const CORES_FILE = join(PLAN, "cores.json");
const ORACLE_FILE = join(PLAN, "oracle.json");
const CGROUP_BASE = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice";

mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

function writeAtomic(file: string, content: string) {
  const tmp = file + ".v2.tmp";
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

// Build frontend bundle once at startup
const DIST = join(APP_ROOT, "dist");
rmSync(DIST, { recursive: true, force: true });
const built = await Bun.build({ entrypoints: [join(APP_ROOT, "web/app.html"), join(APP_ROOT, "web/signin.html")], outdir: DIST, minify: true });
if (!built.success) {
  console.error(built.logs.join("\n"));
  process.exit(1);
}
cpSync(join(APP_ROOT, "web/static"), DIST, { recursive: true });
for (const page of ["app.html", "signin.html"]) {
  const f = join(DIST, page);
  writeFileSync(f, readFileSync(f, "utf8").replace("</head>", '<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icons/icon-180.png"></head>'));
}
const signin = readFileSync(join(DIST, "signin.html"), "utf8");
const publicFiles = new Set<string>([...signin.matchAll(/(?:src|href)="\.?\/?([^"?#]+)"/g)].map((m) => m[1]!).filter((f) => !f.startsWith("http")));
for (const f of readdirSync(join(APP_ROOT, "web/static"), { recursive: true }) as string[]) {
  if (!f.endsWith("/") && existsSync(join(DIST, f)) && !f.match(/^icons$/)) publicFiles.add(f);
}

// VAPID keys (created once, kept in secrets/, never printed)
const VAPID = join(SECRETS, "vapid.json");
if (!existsSync(VAPID)) writeFileSync(VAPID, JSON.stringify(webpush.generateVAPIDKeys()), { mode: 0o600 });
const vapid = JSON.parse(readFileSync(VAPID, "utf8")) as { publicKey: string; privateKey: string };
webpush.setVapidDetails(C.origin, vapid.publicKey, vapid.privateKey);

let app: ReturnType<typeof theApp>;
async function send(p: APush) {
  const s = app.store.read();
  const gone: string[] = [];
  await Promise.all(s.subscriptions.map(async (sub) => {
    try {
      await webpush.sendNotification(sub, JSON.stringify({ title: p.title, body: p.body, url: p.url, tag: p.tag }), { TTL: 3600, urgency: "high" });
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) gone.push(sub.endpoint);
      else console.error("[push]", code ?? "", String((e as Error).message).slice(0, 160));
    }
  }));
  if (gone.length) app.store.change((x) => { x.subscriptions = x.subscriptions.filter((y) => !gone.includes(y.endpoint)); });
}

app = theApp({
  planDir: PLAN,
  approvalsFile: C.approvalsFile,
  who: { owner: C.owner, lead: C.leadSession },
  stateDir: SECRETS,
  dbPath: process.env.MEANDER_DB_PATH ?? join(DATA_DIR, "meander.sqlite"),
  rpID: RP_ID,
  origin: ORIGIN,
  pages: { dir: DIST, publicFiles },
  send,
  vapidPublic: vapid.publicKey,
  repo: C.repo,
  wordsDir: theWordsDir(C, process.env),
  gatesRepo: process.env.MEANDER_GATES_REPO ?? GATES_REPO,
  gatesApproverLogin: process.env.MEANDER_APPROVER_LOGIN,
});

// ---- Initial state import ----
app.readThePlan();
app.readTheCores();
app.readTheQuestions();
app.readTheShipNow();
app.emitEvent({ kind: "daemon_start", host: "hetzner", actor: "meander-v2", summary: `Meander v2 started (${app.view.tasks.length} tasks)` });

// ---- Governor & Host Telemetry State ----
let prevCpu = sampleProcStat();
const cpuHist: number[] = [];
let hetznerPressure: PressureState = "ok";
let oraclePressure: PressureState = "ok";
let oracleWasOk: boolean | null = null;
let oracleWasGates: boolean | null = null;
let prevFreeTurn = false;
let cachedHogs: MemHog[] = scanTopMemoryHogs(6);
let lastVerdict = "ядра в норме";
let lastTurnIds: string[] = [];
let lastFirst: string | null = null;
let lastGlobalActionAt = 0;
let lastGlobalAction: "freeze" | "unfreeze" | null = null;
const lastTaskActionAt: Record<string, number> = {};
let govLog: { at: string; text: string }[] = [];
let stopped: StoppedEntry[] = [];
try {
  const prevCores = JSON.parse(readFileSync(CORES_FILE, "utf8")) as { stopped?: StoppedEntry[]; log?: { at: string; text: string }[] };
  if (Array.isArray(prevCores.stopped)) stopped = prevCores.stopped.filter((s) => s && typeof s.task === "string" && Array.isArray(s.pids));
  if (Array.isArray(prevCores.log)) govLog = prevCores.log.slice(-12);
} catch {}

let cachedWorktrees: { branches: Map<string, string>; heads: Map<string, string> } = worktreesOf("");
let branchesAt = 0;
const readWorktrees = () => {
  if (Date.now() - branchesAt < 120_000) return cachedWorktrees;
  branchesAt = Date.now();
  cachedWorktrees = worktreesOf("");
  try {
    const p = Bun.spawnSync(["git", "-C", REPO_DIR, "worktree", "list", "--porcelain"], { stdout: "pipe", stderr: "ignore" });
    if (p.exitCode === 0) cachedWorktrees = worktreesOf(new TextDecoder().decode(p.stdout));
  } catch {}
  return cachedWorktrees;
};

const readWhere = (): Record<string, unknown> => {
  try { return JSON.parse(readFileSync(join(DATA_DIR, "where.json"), "utf8")); } catch { return {}; }
};

const readTheCpu = aCpuReader();
const startedAt = Date.now();

const hm = () => new Date().toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
const cgOf = (task: string) => `${CGROUP_BASE}/${pauseGroupOf(task)}`;
const moveTo = aMover((text) => {
  sayGov(text);
  app.emitEvent({ kind: "governor_move_failed", host: "hetzner", actor: "governor", summary: text });
});
const cgroupSignal = (pids: number[], mode: "freeze" | "unfreeze", task: string) => {
  if (DRY_GOVERNOR) return;
  const cg = cgOf(task);
  try { mkdirSync(cg, { recursive: true }); } catch {}
  if (mode === "freeze") {
    for (const pid of pids) moveTo(cg, pid);
    try { writeFileSync(`${cg}/cgroup.freeze`, "1"); } catch {}
  } else {
    try { writeFileSync(`${cg}/cgroup.freeze`, "0"); } catch {}
  }
};
/** Moves processes out of the pauses they stand in, into a group that no pause freezes, and says it. */
const freeThem = (pids: Iterable<number>, group: string, said: (n: number, title: string) => string): number[] =>
  freeOfThePause({ pids, stopped, move: (pid) => !DRY_GOVERNOR && moveTo(`${CGROUP_BASE}/${group}`, pid) }).flatMap((f) => {
    sayTheMove(f.task, said(f.pids.length, f.title), f.pids);
    return f.pids;
  });
const sayTheMove = (task: string, msg: string, pids: number[]) => {
  sayGov(msg);
  app.emitEvent({ kind: "governor_move", task_id: task, host: "hetzner", actor: "governor", summary: msg, data: { pids } });
};
/** The processes of the oracle-runs the guard freed, while they are on their way to Oracle. */
const freedRuns = new Set<number>();
/** Every process a frozen task's cgroup holds, its light children too. */
const frozenIn = (task: string): number[] => {
  try { return readFileSync(`${cgOf(task)}/cgroup.procs`, "utf8").split("\n").filter(Boolean).map(Number); } catch { return []; }
};
const sayGov = (text: string) => { govLog = [...govLog, { at: hm(), text }].slice(-12); };

const cpuAvg = (samples: number) => {
  if (!cpuHist.length) return 0;
  const slice = cpuHist.slice(-samples);
  return (slice.reduce((a, b) => a + b, 0) / slice.length) * 100;
};

const busyJsonFile = join(DATA_DIR, "busy.json");
function mergeActiveLeasesIntoBusyJson(now = Date.now()) {
  try {
    const raw = existsSync(busyJsonFile) ? JSON.parse(readFileSync(busyJsonFile, "utf8")) : { at: new Date(now).toISOString(), tasks: {}, unread: {} };
    const tasksMap = (raw.tasks && typeof raw.tasks === "object" ? raw.tasks : {}) as Record<string, Array<{ kind?: string; source?: string; n?: number; since?: number; text?: string }>>;
    // Strip previous lease-derived entries first so refreshes are 100% idempotent.
    for (const id of Object.keys(tasksMap)) {
      if (Array.isArray(tasksMap[id])) tasksMap[id] = tasksMap[id]!.filter((r) => r?.source !== "lease");
    }
    const active = app.db.listActiveLeases(now);
    const byTask = new Map<string, typeof active>();
    for (const l of active) {
      const list = byTask.get(l.task_id) ?? [];
      list.push(l);
      byTask.set(l.task_id, list);
    }
    for (const [taskId, leases] of byTask) {
      const existing = tasksMap[taskId] ?? [];
      const existingText = existing.map((r) => r.text ?? "").join(" ");
      const unseenWorkers = [...new Set(leases.map((l) => l.worker_id))].filter((w) => !existingText.includes(w));
      if (!unseenWorkers.length) continue;
      const since = Math.min(...leases.map((l) => l.started_at));
      const hhmm = new Date(since).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
      existing.push({
        kind: "builder",
        source: "lease",
        n: unseenWorkers.length,
        since,
        text: `lease ${unseenWorkers.join(", ")} since ${hhmm}`,
      });
      tasksMap[taskId] = existing;
    }
    writeAtomic(busyJsonFile, JSON.stringify({ ...raw, at: new Date(now).toISOString(), tasks: tasksMap }));
  } catch {}
}

// Keep Hetzner metrics fresh every 2s + reap expired leases/slots + sync tasks.json/yuri.json
let lastLeaseFingerprint = "";
function fastLoop() {
  const now = Date.now();
  const planChanged = app.readThePlan();
  const questionsChanged = app.readTheQuestions();
  const shipNowChanged = app.readTheShipNow();

  const curCpu = sampleProcStat();
  const busy = 1 - (curCpu.idle - prevCpu.idle) / Math.max(1, curCpu.all - prevCpu.all);
  prevCpu = curCpu;
  cpuHist.push(Math.max(0, Math.min(1, busy)));
  if (cpuHist.length > 90) cpuHist.shift(); // 90 * 2s = 3 min window

  const expiredLeases = app.db.reapExpiredLeases(now);
  for (const l of expiredLeases) {
    app.emitEvent({ kind: "lease_expired", task_id: l.task_id, host: l.host, actor: l.worker_id, summary: `lease expired: ${l.kind} ${l.task_id} (${l.host})` });
  }
  const expiredSlots = app.db.reapExpiredSlots(now);
  for (const s of expiredSlots) {
    app.emitEvent({ kind: "slot_expired", task_id: s.task_id, host: s.host, actor: s.worker_id, summary: `slot expired: ${s.kind} (${s.host})` });
  }

  const busy1Pct = cpuAvg(30); // 60s
  const busy3Pct = cpuAvg(90); // 180s
  const hSlots = app.db.listActiveSlots("hetzner", now);
  const hmRow = readHetznerMetrics({
    now,
    busy1Pct,
    busy3Pct,
    prevPressure: hetznerPressure,
    activeSlots: hSlots,
    hogs: cachedHogs,
    verdict: lastVerdict,
  });
  hetznerPressure = hmRow.pressure;
  app.db.upsertHostMetrics(hmRow);
  app.db.setFact({
    key: "host.hetzner",
    value: { cpu: hmRow.cpu_pct, cpu3: hmRow.cpu_avg3_pct, load1: hmRow.load1, ram_avail_mb: hmRow.ram_avail_mb, swap_used_mb: hmRow.swap_used_mb, pressure: hmRow.pressure },
    source: "/proc",
    observed_at: now,
    ttl_ms: 15_000,
    status: "fresh",
  });

  app.view.live = {
    ...app.view.live,
    box: {
      at: new Date(now).toISOString(),
      busy1: hmRow.cpu_pct,
      busy3: hmRow.cpu_avg3_pct,
      load: hmRow.load1,
      cores: hmRow.cores,
      verdict: lastVerdict,
      stopped: stopped.map((s) => ({ task: s.task, title: s.title, since: s.since, why: s.why })),
    },
  };

  const leaseFp = app.db.listActiveLeases(now).map((l) => `${l.task_id}:${l.worker_id}:${l.kind}`).sort().join("|");
  if (leaseFp !== lastLeaseFingerprint || expiredLeases.length) {
    lastLeaseFingerprint = leaseFp;
    mergeActiveLeasesIntoBusyJson(now);
  }
  if (planChanged || questionsChanged || shipNowChanged || expiredLeases.length || expiredSlots.length) {
    app.tell();
    void app.aLook();
  }
}

// Anti-thrash Governor loop (every 5s) + atomic legacy cores.json mirror for Claude hooks
function governorLoop() {
  const now = Date.now();
  let rawTasks: Array<{ id: string; title: string; status: string; trees?: string[]; dirs?: string[]; steps?: Array<{ done?: boolean; by?: string }> }> = [];
  let words: { approved?: string[]; paused?: string[] } = {};
  try {
    const parsed = JSON.parse(readFileSync(join(PLAN, "tasks.json"), "utf8"));
    rawTasks = Array.isArray(parsed) ? parsed : parsed.tasks ?? [];
  } catch {}
  try {
    words = JSON.parse(readFileSync(join(PLAN, C.approvalsFile), "utf8"));
  } catch {}

  const approved = words.approved ?? [];
  const paused = words.paused ?? [];
  const places = placesOf({ tasks: rawTasks, approved, paused }) as Array<{ t: (typeof rawTasks)[number]; i: number }>;
  const ordered = places.map((x) => x.t);
  const where = whereOf({ tasks: rawTasks, record: readWhere(), worktrees: readWorktrees(), repoDir: REPO_DIR });
  // A frozen process whose owner the record no longer names (its builder ended) keeps the task it was frozen under.
  const frozenUnder = (pid: number) => stopped.find((s) => s.task !== "no-task" && s.pids.includes(pid))?.task ?? null;

  // What oracle-run sends away takes almost no core here: no pause holds it, and one that stands in a pause goes out of it.
  const box = theBox();
  const runs = oracleRuns("/proc", box);
  for (const pid of freeThem(runs, "tommos-oracle-run", (n, title) => `oracle-run (процессов: ${n}) вышел из паузы «${title}»: он отправляет работу на Oracle`)) freedRuns.add(pid);
  // The Meta stand's runner (tommos-the-stands-runner-pass / the-stands-own-runner) is never frozen; one in a pause goes out of it.
  const stands = standRuns("/proc", box);
  freeThem(stands, "tommos-stand-runner", (n, title) => `проход стенда (процессов: ${n}) вышел из паузы «${title}»: стенд не встаёт на паузу`);
  const scanned = scanHeavyProcessesForTask((p) => ownerOf(p, where) ?? frozenUnder(p.pid), "/proc", new Set([...runs, ...stands]));
  const walks = walksWithATurn();
  const heavyOf = (id: string) => scanned.filter((p) => p.task === id);
  const loose = scanned.filter((p) => !p.task || !ordered.some((t) => t.id === p.task));

  const hosts = app.db.listHostMetrics();
  const h = hosts.find((x) => x.host === "hetzner");
  const cores = h?.cores ?? (os.cpus().length || 8);
  const load1 = h?.load1 ?? 0;
  const busy1 = cpuAvg(30);
  const busy3 = cpuAvg(90);
  const ramAvailMb = h?.ram_avail_mb ?? 32_768;
  const psiMemSome = h?.psi_mem_some ?? null;
  const psiCpuSome = h?.psi_cpu_some ?? null;

  // Hysteresis for turn width (eliminates 23:00-23:02 flip-flop!)
  prevFreeTurn = nextTurnFree(busy3, prevFreeTurn);
  let turnIds: string[] = lastTurnIds;
  let first: string | null = lastFirst;
  try {
    const t = theTurn({ approved, paused, tasks: rawTasks, now, free: prevFreeTurn });
    turnIds = t.turn;
    first = t.first;
    lastTurnIds = turnIds;
    lastFirst = first;
  } catch {}
  const inTurn = new Set(turnIds);

  // A review before a push of a task in the turn is never frozen; one that stands in a pause goes out of it.
  const reviews = reviewsByTask((p) => ownerOf(p, where) ?? frozenUnder(p.pid), "/proc", box);
  freeThem([...reviews].filter(([, task]) => task && inTurn.has(task)).map(([pid]) => pid), "tommos-review", (n, title) => `проверка перед отправкой (процессов: ${n}) вышла из паузы «${title}»: очередь дошла до её задачи`);
  const mayStand = (ps: typeof scanned) => whomToPause(ps, reviews, inTurn, overTheLimit(busy3, hetznerPressure));

  // A process frozen before its task was known goes to its task: thawed when that task runs, frozen with it when it stands.
  const members = Object.fromEntries(stopped.map((s) => [s.task, frozenIn(s.task).map((pid) => {
    const f = factsOfProcess(pid);
    return { pid, task: f && ownerOf(f, where) };
  })]));
  const moved = new Map<string, { frozen: boolean; pids: number[] }>();
  for (const m of movesOf({ stopped, members, order: ordered.map((t) => t.id) })) {
    if (!m.frozen) cgroupSignal([], "unfreeze", m.to); // its cgroup may keep an old freeze
    if (!DRY_GOVERNOR && !moveTo(cgOf(m.to), m.pid)) continue;
    for (const s of stopped) {
      if (s.task === m.from) s.pids = s.pids.filter((pid) => pid !== m.pid);
      if (s.task === m.to && !s.pids.includes(m.pid)) s.pids.push(m.pid);
    }
    moved.set(m.to, { frozen: m.frozen, pids: [...(moved.get(m.to)?.pids ?? []), m.pid] });
  }
  for (const [id, x] of moved) {
    const msg = `процессы (${x.pids.length}) нашли свою задачу «${ordered.find((t) => t.id === id)!.title}»: ${x.frozen ? "стоят вместе с ней" : "пауза снята"}`;
    sayTheMove(id, msg, x.pids);
  }
  // Drop dead stopped entries; what their cgroup still holds (light children of a killed process) goes on.
  stopped = stopped.filter((s) => {
    const alive = s.pids.some((pid) => existsSync(`/proc/${pid}`));
    if (!alive) cgroupSignal([], "unfreeze", s.task);
    return alive;
  });
  // Keep any new heavy child of an already frozen task inside its cgroup, but never one that holds a lock of the box or belongs to a walk with the turn
  const taken: number[] = [];
  for (const s of stopped) {
    const fresh = mayStand(heavyOf(s.task)).filter((p) => !s.pids.includes(p.pid) && !holdTheBox([p], walks)).map((p) => p.pid);
    if (fresh.length) {
      cgroupSignal(fresh, "freeze", s.task);
      s.pids.push(...fresh);
      taken.push(...fresh);
    }
  }
  const back = wentBack(freedRuns, taken, runs);
  for (const s of stopped) {
    const pids = back.filter((pid) => s.pids.includes(pid));
    if (pids.length) sayTheMove(s.task, `oracle-run (процессов: ${pids.length}) снова в паузе «${s.title}»: Oracle его не взял, проверка идёт на этой машине`, pids);
  }

  const runningRows = [
    ...places.map(({ t, i }) => ({ t, i, ps: heavyOf(t.id) })),
    { t: { id: "no-task", title: "Процессы без задачи" }, i: 999, ps: loose },
  ].filter((x) => x.ps.length > 0);

  const rows = runningRows.map((x) => ({ ...x, pids: mayStand(x.ps).map((p) => p.pid) }));
  const review = (id: string) => `the review of ${id}`;
  // At every look, so that the next one has a look to compare with.
  const cpuOf = readTheCpu(rows.flatMap((x) => x.ps.map((p) => ({ pid: p.pid, of: x.pids.includes(p.pid) ? x.t.id : review(x.t.id) }))));
  // A task between two of its commands has no process at this look; its minute still says that it works.
  const between = places.filter(({ t }) => cpuOf.has(t.id) && !rows.some((x) => x.t.id === t.id)).map(({ t, i }) => ({ t, i, ps: [], pids: [] }));
  const candidates: GovernorCandidate[] = [...rows, ...between].map((x) => {
    const pids = x.pids;
    const live = cpuOf.get(x.t.id)?.live ?? 0;
    const locked = holdTheBox(x.ps, walks);
    return {
      task_id: x.t.id,
      title: x.t.title,
      orderIndex: x.i,
      inTurn: inTurn.has(x.t.id),
      locked,
      cpuPct: live,
      restPct: (cpuOf.get(x.t.id)?.all ?? 0) - live + (cpuOf.get(review(x.t.id))?.all ?? 0),
      pids,
    };
  });

  const decision = decideGovernor({
    now,
    busy1,
    busy3,
    load1,
    cores,
    ramAvailMb,
    psiMemSome,
    psiCpuSome,
    startedAt,
    pressure: hetznerPressure,
    running: candidates,
    stopped,
    lastGlobalActionAt,
    lastTaskActionAt,
    busyNow: cpuAvg(5),
    lastGlobalAction,
  });
  if (decision.action !== "none") lastGlobalAction = decision.action;

  if (decision.action === "freeze") {
    cgroupSignal(decision.pids, "freeze", decision.task_id);
    stopped.push({ task: decision.task_id, title: decision.title, since: hm(), pids: decision.pids, why: decision.why });
    lastGlobalActionAt = now;
    lastTaskActionAt[decision.task_id] = now;
    const msg = `пауза «${decision.title}»: ${decision.reason}`;
    sayGov(msg);
    lastVerdict = `стоит ${stopped.length} по ядрам`;
    app.emitEvent({ kind: "governor_freeze", task_id: decision.task_id, host: "hetzner", actor: "governor", summary: msg, data: { why: decision.why, busy3: Math.round(busy3), load1 } });
  } else if (decision.action === "unfreeze") {
    cgroupSignal(decision.pids, "unfreeze", decision.task_id);
    stopped = stopped.filter((s) => s.task !== decision.task_id);
    lastGlobalActionAt = now;
    lastTaskActionAt[decision.task_id] = now;
    const msg = `снята пауза «${decision.title}»: ${decision.reason}`;
    sayGov(msg);
    lastVerdict = stopped.length ? `стоит ${stopped.length} по ядрам` : "ядра свободны";
    app.emitEvent({ kind: "governor_unfreeze", task_id: decision.task_id, host: "hetzner", actor: "governor", summary: msg, data: { busy3: Math.round(busy3), load1 } });
  } else {
    lastVerdict = decision.verdict;
  }

  // Atomic mirror of legacy cores.json so Claude hooks / external tools keep working seamlessly
  writeAtomic(
    CORES_FILE,
    JSON.stringify({
      at: new Date(now).toISOString(),
      ...(DRY_GOVERNOR ? { dry: true } : {}),
      busy1: Math.round(busy1),
      busy3: Math.round(busy3),
      load: Number(load1.toFixed(2)),
      cores,
      verdict: lastVerdict,
      turn: turnIds,
      width: turnIds.length,
      first,
      freeTurn: prevFreeTurn,
      ramAvailMb,
      psiMemSome,
      running: runningRows.map((x) => ({
        task: x.t.id,
        n: x.ps.length,
        ...(x.i === 999 ? { procs: looseProcs(x.ps) } : {}),
      })),
      stopped,
      log: govLog,
    }),
  );

  app.tell();
}

// Oracle SSH probe (every 15s, non-blocking)
let oracleBusy = false;
async function oracleLoop() {
  if (oracleBusy) return;
  oracleBusy = true;
  try {
    const now = Date.now();
    const oSlots = app.db.listActiveSlots("oracle", now);
    const m = await probeOracleMetrics({
      sshKey: C.oracleSshKey,
      remote: C.oracleRemote,
      prevPressure: oraclePressure,
      activeSlots: oSlots,
      now,
    });
    oraclePressure = m.pressure;
    app.db.upsertHostMetrics(m);
    app.db.setFact({
      key: "host.oracle",
      value: m.ok ? { load1: m.load1, cores: m.cores, ram_avail_mb: m.ram_avail_mb, gates_running: m.gates_running, slots_busy: m.slots_busy } : null,
      source: "ssh oracle",
      observed_at: m.ok ? now : null,
      ttl_ms: 45_000,
      status: m.ok ? "fresh" : "unread",
      error: m.error,
    });
    writeAtomic(
      ORACLE_FILE,
      JSON.stringify({
        at: new Date(now).toISOString(),
        ok: m.ok,
        load: m.ok ? m.load1 : null,
        cores: m.cores,
        slots: m.slots_total,
        slotsBusy: m.slots_busy,
        gatesRunning: m.gates_running,
        error: m.error,
      }),
    );
    if (oracleWasOk !== null && oracleWasOk !== m.ok) {
      app.emitEvent({ kind: "oracle_status", host: "oracle", actor: "probe", summary: m.ok ? `Oracle online (load=${m.load1})` : `Oracle offline: ${m.error}` });
    } else if (oracleWasGates !== null && oracleWasGates !== m.gates_running) {
      app.emitEvent({ kind: "oracle_gates", host: "oracle", actor: "probe", summary: m.gates_running ? "Oracle: gates started (priority)" : "Oracle: gates finished (free for checks)" });
    }
    oracleWasOk = m.ok;
    oracleWasGates = m.gates_running;
    app.tell();
  } finally {
    oracleBusy = false;
  }
}

// GitHub/record live view using Meander repo's OWN daemon/plan-live.mjs (never drifted copy!)
let liveBusy = false;
async function liveLoop() {
  if (liveBusy) return;
  liveBusy = true;
  const planLiveScript = join(REPO_ROOT, "daemon", "plan-live.mjs");
  try {
    const p = Bun.spawn(["node", planLiveScript], { stdout: "pipe", stderr: "pipe" });
    const killer = setTimeout(() => { try { p.kill(); } catch {} }, 25_000);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(killer);
    if (code !== 0) throw new Error(`plan-live.mjs exit ${code}: ${err.trim().slice(0, 80)}`);
    mergeActiveLeasesIntoBusyJson(Date.now());
    app.takeTheLive(out);
  } catch (e) {
    const msg = "Живые данные не прочитаны: " + String(e instanceof Error ? e.message : e).slice(0, 120);
    app.view.live = { ...app.view.live, error: msg };
    app.db.setFact({ key: "github.plan_live", value: null, source: "plan-live.mjs", observed_at: null, ttl_ms: 60_000, status: "unread", error: msg });
  } finally {
    liveBusy = false;
    app.tell();
    void app.aLook();
  }
}

// PR merge conflicts check (once a minute, explicit facts honesty)
async function conflictsLoop() {
  const now = Date.now();
  const byPr = new Map<number, string>();
  const done = new Set(app.view.tasks.filter((t) => t.status === "done").map((t) => t.id));
  for (const t of app.view.tasks) {
    if (app.view.words.approved.includes(t.id) && !done.has(t.id)) {
      for (const n of t.prs) byPr.set(n, t.id);
    }
  }
  if (!byPr.size) {
    app.setConflicts([]);
    app.db.setFact({ key: "github.conflicts", value: { count: 0 }, source: "gh graphql", observed_at: now, ttl_ms: 180_000, status: "fresh" });
    return;
  }
  try {
    const [owner, name] = C.repo.split("/");
    const q = `query{repository(owner:"${owner}",name:"${name}"){${[...byPr.keys()].map((n) => `p${n}:pullRequest(number:${n}){state mergeable}`).join(" ")}}}`;
    const p = Bun.spawn(["gh", "api", "graphql", "-f", `query=${q}`], { stdout: "pipe", stderr: "pipe" });
    const killer = setTimeout(() => { try { p.kill(); } catch {} }, 15_000);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(killer);
    if (code !== 0) {
      app.db.setFact({ key: "github.conflicts", value: null, source: "gh graphql", observed_at: null, ttl_ms: 180_000, status: "unread", error: (err || `gh exit ${code}`).trim().slice(0, 120) });
      return;
    }
    const repo = (JSON.parse(out).data?.repository ?? {}) as Record<string, { state: string; mergeable: string } | null>;
    const ids = new Set<string>();
    for (const [n, id] of byPr) {
      const pr = repo[`p${n}`];
      if (pr?.state === "OPEN" && pr.mergeable === "CONFLICTING") ids.add(id);
    }
    app.setConflicts([...ids]);
    app.db.setFact({ key: "github.conflicts", value: { count: ids.size, checked: byPr.size }, source: "gh graphql", observed_at: now, ttl_ms: 180_000, status: "fresh" });
    void app.aLook();
  } catch (e) {
    app.db.setFact({ key: "github.conflicts", value: null, source: "gh graphql", observed_at: null, ttl_ms: 180_000, status: "unread", error: String(e instanceof Error ? e.message : e).slice(0, 120) });
  }
}

// Memory Guardian: smart alerts (persisted in SQLite meta) + runaway process watchdog replacing cron the-memory-watch.py
const GUARDIAN_META_KEY = "memory_guardian_state";
let guardianState: GuardianState = {};
try {
  const saved = app.db.getMeta(GUARDIAN_META_KEY);
  if (saved) guardianState = JSON.parse(saved) as GuardianState;
} catch {}
// How long each vitest run worked without its frozen time: kept over a restart of the service.
const RUNS_META_KEY = "memory_guardian_runs";
let runsBook: RunsBook | undefined;
try {
  const saved = app.db.getMeta(RUNS_META_KEY);
  if (saved) runsBook = JSON.parse(saved) as RunsBook;
} catch {}
let watchdogBusy = false;
async function memoryGuardianLoop() {
  const now = Date.now();
  const hosts = app.db.listHostMetrics();
  const oomTotal = readOomKillCount();
  let stateChanged = false;
  for (const m of hosts) {
    const { next, alerts } = evaluateHostAlerts({
      metric: m,
      prev: guardianState[m.host],
      oomKillTotal: m.host === "hetzner" ? oomTotal : null,
      now,
    });
    if (JSON.stringify(next) !== JSON.stringify(guardianState[m.host])) {
      guardianState[m.host] = next;
      stateChanged = true;
    }
    for (const a of alerts) {
      app.emitEvent({ kind: a.kind, host: a.host, actor: "memory-guardian", summary: `${a.title}: ${a.body.split("\n")[0]}` });
      void send({ title: a.title, body: a.body, lines: [a.body] }).catch(() => {});
      if (a.sendTelegram) void sendTelegramAlert(C.courier, `${a.title}\n${a.body}`);
    }
  }
  if (stateChanged) app.db.setMeta(GUARDIAN_META_KEY, JSON.stringify(guardianState));

  if (watchdogBusy) return;
  watchdogBusy = true;
  try {
    const rows = scanUserProcesses();
    const hadRuns = Object.keys(runsBook?.runs ?? {}).length > 0;
    runsBook = theRunsWorked(runsBook, rows, now);
    if (hadRuns || Object.keys(runsBook.runs).length) app.db.setMeta(RUNS_META_KEY, JSON.stringify(runsBook));
    const hits = findRunawayProcesses(rows, now, process.pid, runsBook);
    for (const { row, why } of hits) {
      const line = await stopProcessGroup(row, why, DRY_GOVERNOR);
      app.emitEvent({ kind: DRY_GOVERNOR ? "memory_watchdog_dry" : "memory_watchdog_kill", host: "hetzner", actor: "memory-guardian", summary: line, data: { pid: row.pid, mb: row.mb, cwd: row.cwd } });
      if (!DRY_GOVERNOR) {
        void send({ title: "Meander: остановлен процесс", body: `${row.cwd}: ${why}`, lines: [line] }).catch(() => {});
      }
      app.tell();
    }
  } finally {
    watchdogBusy = false;
  }
}

// TommosCRM/gates open PRs missing owner's APPROVED review (every 2 minutes, non-blocking)
let gatesBusy = false;
async function gatesPrsLoop() {
  if (gatesBusy) return;
  gatesBusy = true;
  try {
    await app.syncGatesPrs();
  } finally {
    gatesBusy = false;
  }
}

// Kick off loops cleanly
fastLoop();
setTimeout(governorLoop, 1500);
setTimeout(() => void memoryGuardianLoop(), 8_000);
void oracleLoop();
void liveLoop();
setTimeout(() => void conflictsLoop(), 5000);
setTimeout(() => void gatesPrsLoop(), 2500);

const timers = [
  setInterval(fastLoop, 2_000),
  setInterval(governorLoop, 5_000),
  setInterval(() => { cachedHogs = scanTopMemoryHogs(6); }, 15_000),
  setInterval(() => void memoryGuardianLoop(), 30_000),
  setInterval(() => void oracleLoop(), 15_000),
  setInterval(() => void liveLoop(), 15_000),
  setInterval(() => void conflictsLoop(), 60_000),
  setInterval(() => void gatesPrsLoop(), GATES_POLL_MS),
];

const server = Bun.serve({ hostname: "127.0.0.1", port: PORT, fetch: app.fetch, idleTimeout: 0 });
console.log(`Meander v2 on 127.0.0.1:${PORT} for ${ORIGIN} (db: ${process.env.MEANDER_DB_PATH ?? join(DATA_DIR, "meander.sqlite")}, dryGov: ${DRY_GOVERNOR})`);

const shutdown = () => {
  for (const t of timers) clearInterval(t);
  try { server.stop(true); } catch {}
  try { app.db.close(); } catch {}
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
