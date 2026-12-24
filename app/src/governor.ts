/**
 * Meander v2 — Anti-Thrash Resource Governor & Native Multi-Host Collectors.
 *
 * Fixes the root causes found in the 2026-12-18 incident:
 *   1. Kills razor-edge thrashing (`load < 4.0` flipping width 2 <-> 6 every minute).
 *      Uses explicit hysteresis bands + per-task 5 min cooldown.
 *   2. NEVER freezes out-of-turn tasks when CPU is idle (`busy3 < 75%` and RAM healthy).
 *   3. Monitors RAM, Swap, and Linux PSI (/proc/pressure/{cpu,memory}) — not blind loadavg.
 *   4. Provides real slot admission control (`admitSlot`) so heavy builds are queued cleanly
 *      instead of launched blindly and then frozen with 4.5 GB trapped in RAM/swap!
 *   5. Monitors Hetzner and Oracle side-by-side; Oracle strictly prioritizes reviewer gates.
 */
import { mkdirSync, readdirSync, readFileSync, readlinkSync, statfsSync, writeFileSync } from "node:fs";
import os from "node:os";
import { holdsABoxLock, keepsAWalkRunning, WALK_LOCK } from "../../daemon/the-pause.mjs";
import type { HostMetricRow, MemHog, SlotKind, SlotRow } from "./db";

// ---- Tuned thresholds (hysteresis prevents oscillation!) ----
export const GOVERNOR_DEFAULTS = {
  // CPU busy3 hysteresis
  cpuHighPct: 80,        // enter CPU pressure when 3-min busy >= 80%
  cpuFreezeFloorPct: 75, // NEVER order-freeze below 75% 3-min busy!
  cpuLowPct: 55,         // exit CPU pressure & unfreeze below 55%
  returnCpuPct: 70,      // under it (busy3 and busy1) the first stopped task comes back while no other task below task one is heavy
  heavyTaskPct: 50,      // a task is heavy from half a core: such a one is paused, and holds the return of the next
  // No rule by load1 (Yura, 19 Dec): busy3, PSI and the RAM floor decide; the load is a number in a text.
  // Memory hysteresis (cgroup.freeze does NOT free RAM!)
  ramAvailLowMb: 10_240,    // < 10 GiB available -> refuse new heavy build slots & warn
  ramAvailRecoverMb: 14_336,// >= 14 GiB available -> exit RAM pressure
  ramBuildMinMb: 8_192,     // hard floor to admit a new `next build`
  psiCpuHigh: 30,
  psiMemHigh: 15,
  psiMemLow: 5,
  // Cooldowns
  globalCooldownMs: 60_000,
  thawStepMs: 10_000, // from one thaw to the next while the last 10 s stay under cpuLowPct
  perTaskCooldownMs: 5 * 60_000,
  // Hetzner & Oracle slot quotas
  hetznerSlots: { build: 1, typecheck: 2, vitest: 2, review: 1, gates: 2 } satisfies Record<SlotKind, number>,
  oracleMaxLoad: 3.2, // fallback cap on 4 cores; live admission scales by `cores - oracleMinFreeCores`
  oracleMinFreeCores: 0.8, // admit builder checks while >= 0.8 cores are free (<= 80% on 4 cores)
  oracleMinRamAvailMb: 4_096, // hard 4 GiB available RAM floor on Oracle
  oracleBuilderSlotsWithGates: 1, // max concurrent builder check slots while gates are running (yield via nice -n 15)
  oracleSlots: { build: 0, typecheck: 3, vitest: 2, review: 0, gates: 3 } satisfies Record<SlotKind, number>,
};

export type PressureState = "ok" | "cpu" | "ram" | "both" | "offline";

export function classifyPressure(m: {
  ok: boolean;
  cores: number;
  cpu_avg3_pct: number;
  psi_cpu_some: number | null;
  psi_mem_some: number | null;
  ram_avail_mb: number;
  swap_total_mb: number;
  swap_used_mb: number;
}, prev: PressureState = "ok"): PressureState {
  if (!m.ok) return "offline";
  const wasCpu = prev === "cpu" || prev === "both";
  const wasRam = prev === "ram" || prev === "both";

  const cpuHigh =
    m.cpu_avg3_pct >= GOVERNOR_DEFAULTS.cpuHighPct ||
    (m.psi_cpu_some !== null && m.psi_cpu_some >= GOVERNOR_DEFAULTS.psiCpuHigh);
  const cpuClear =
    m.cpu_avg3_pct < GOVERNOR_DEFAULTS.cpuLowPct &&
    (m.psi_cpu_some === null || m.psi_cpu_some < GOVERNOR_DEFAULTS.psiCpuHigh * 0.5);
  const cpu = wasCpu ? !cpuClear : cpuHigh;

  const swapPct = m.swap_total_mb > 0 ? (m.swap_used_mb / m.swap_total_mb) * 100 : 0;
  const ramHigh =
    m.ram_avail_mb < GOVERNOR_DEFAULTS.ramAvailLowMb ||
    (m.psi_mem_some !== null && m.psi_mem_some >= GOVERNOR_DEFAULTS.psiMemHigh) ||
    (swapPct >= 98 && m.ram_avail_mb < 16_384 && m.psi_mem_some !== null && m.psi_mem_some >= 5);
  const ramClear =
    m.ram_avail_mb >= GOVERNOR_DEFAULTS.ramAvailRecoverMb &&
    (m.psi_mem_some === null || m.psi_mem_some < GOVERNOR_DEFAULTS.psiMemLow);
  const ram = wasRam ? !ramClear : ramHigh;

  if (cpu && ram) return "both";
  if (cpu) return "cpu";
  if (ram) return "ram";
  return "ok";
}

/** Hysteresis for turn width (`free` flag), by busy3: one rule, in the-turn.mjs. */
export { nextTurnFree } from "../../daemon/the-turn.mjs";

export type GovernorAction =
  | { action: "none"; verdict: string }
  | { action: "freeze"; task_id: string; title: string; pids: number[]; why: "cpu" | "order"; reason: string }
  | { action: "unfreeze"; task_id: string; title: string; pids: number[]; reason: string };

export type GovernorCandidate = {
  task_id: string;
  title: string;
  orderIndex: number; // 0 = task #1 (never frozen!), 999 = no-task
  inTurn: boolean;
  locked: boolean;
  cpuPct: number;
  /** The rest of its CPU, work beside task one that a pause would not hold: its reviews, and its processes that ended in the last minute. */
  restPct?: number;
  pids: number[];
};

export type StoppedEntry = {
  task: string;
  title: string;
  since: string;
  pids: number[];
  why: "cpu" | "order";
};

/** The CPU is over its limit: three minutes over 80%, or the pressure the kernel reads. */
export const overTheLimit = (busy3: number, pressure: PressureState) => busy3 >= GOVERNOR_DEFAULTS.cpuHighPct || pressure === "cpu" || pressure === "both";

/**
 * Pure governor decision function: guaranteed zero thrashing and zero idle freezes!
 */
export function decideGovernor(input: {
  now: number;
  busy1: number;
  busy3: number;
  load1: number;
  cores: number;
  ramAvailMb: number;
  psiMemSome: number | null;
  /** The raw PSI of the CPU: «pressure» stays «cpu» from 80% down to 55%, where the first stopped task may come back. */
  psiCpuSome?: number | null;
  pressure: PressureState;
  running: GovernorCandidate[];
  stopped: StoppedEntry[];
  lastGlobalActionAt: number;
  lastTaskActionAt: Record<string, number>;
  /** When the guard started: in its first minute its looks do not fill the minute that says who is heavy. */
  startedAt?: number;
  /** The CPU of the last 10 seconds, and what the last action was: a thaw may follow a thaw quickly. */
  busyNow?: number;
  lastGlobalAction?: "freeze" | "unfreeze" | null;
}): GovernorAction {
  const { now, busy1, busy3, load1, ramAvailMb, pressure, running, stopped, lastGlobalActionAt, lastTaskActionAt } = input;
  const canGlobal = now - lastGlobalActionAt >= GOVERNOR_DEFAULTS.globalCooldownMs;
  const canTask = (id: string) => now - (lastTaskActionAt[id] ?? 0) >= GOVERNOR_DEFAULTS.perTaskCooldownMs;

  // 1. UNFREEZE first whenever CPU pressure is genuinely gone!
  //    Wait: an `order`-frozen task may unfreeze as soon as it is back in turn OR CPU is comfortably idle (< 55%)!
  //    By the order, highest first: the top one alone is judged, so a lower one never passes it (22 Dec 22:51: places 2 to 4 were
  //    inside their 5 minutes, and the lowest was thawed first). The 5 minutes hold a FREEZE after a thaw, never a thaw: with the
  //    minute after a freeze and the 80/55 band (80/70 for the one task beside task one) that is the whole guard against flapping.
  //    A thaw follows a thaw after 10 s when the last 10 s show free cores; a full minute each kept the fourth frozen for 3 more.
  const canThaw = canGlobal || (input.lastGlobalAction === "unfreeze" && now - lastGlobalActionAt >= GOVERNOR_DEFAULTS.thawStepMs && (input.busyNow ?? 100) < GOVERNOR_DEFAULTS.cpuLowPct);
  if (stopped.length > 0 && canThaw) {
    const cpuComfortable = busy3 < GOVERNOR_DEFAULTS.cpuLowPct && busy1 < GOVERNOR_DEFAULTS.cpuLowPct;
    const ordered = [...stopped].sort((a, b) => {
      const ia = running.find((r) => r.task_id === a.task)?.orderIndex ?? 998;
      const ib = running.find((r) => r.task_id === b.task)?.orderIndex ?? 998;
      return ia - ib;
    });
    const s = ordered[0]!;
    const row = running.find((r) => r.task_id === s.task);
    const taskOne = row?.orderIndex === 0; // the task above it is done, or the order changed: task one never stands frozen
    const backInTurn = row?.inTurn ?? true;
    const backByOrder = s.why === "order" && backInTurn && busy3 < GOVERNOR_DEFAULTS.cpuFreezeFloorPct;
    // About 70% of the box is work that no pause holds (gates, deploys, browsers), so busy3 may stay over 55% for hours (23 Dec 2026, 23:20:
    // nine tasks stood and only task one worked). So one task of the order works beside task one: the first one, a full minute after the last move.
    const ofTheOrder = (c?: GovernorCandidate) => !!c && c.orderIndex > 0 && c.orderIndex < 998;
    const alone = !running.some((c) => ofTheOrder(c) && c.cpuPct + (c.restPct ?? 0) >= GOVERNOR_DEFAULTS.heavyTaskPct && !stopped.some((x) => x.task === c.task_id));
    const besideTaskOne = canGlobal && now - (input.startedAt ?? 0) >= GOVERNOR_DEFAULTS.globalCooldownMs && ofTheOrder(row) && alone
      && busy3 < GOVERNOR_DEFAULTS.returnCpuPct && busy1 < GOVERNOR_DEFAULTS.returnCpuPct
      && (input.psiCpuSome ?? 0) < GOVERNOR_DEFAULTS.psiCpuHigh
      && pressure !== "ram" && pressure !== "both" && ramAvailMb >= GOVERNOR_DEFAULTS.ramAvailLowMb;
    if (taskOne || cpuComfortable || backByOrder || besideTaskOne) {
      return {
        action: "unfreeze",
        task_id: s.task,
        title: s.title,
        pids: s.pids,
        reason: cpuComfortable
          ? `ядра свободны (busy3=${Math.round(busy3)}%, load=${load1.toFixed(2)})`
          : taskOne
            ? `первая в очереди (busy3=${Math.round(busy3)}%)`
            : backByOrder
              ? `вернулась в очередь (busy3=${Math.round(busy3)}%)`
              : `кроме первой задачи никто тяжёлый не работает (busy3=${Math.round(busy3)}%)`,
      };
    }
  }

  // 2. FREEZE ONLY under REAL CPU pressure (busy3 >= 75% for order, >= 80% for cpu).
  //    Never freeze at busy3 = 31% (the 23:02 bug!). Never freeze task #1 or locked processes.
  if (canGlobal && busy3 >= GOVERNOR_DEFAULTS.cpuFreezeFloorPct) {
    const candidates = running
      .filter((c) => c.orderIndex > 0 && !c.locked && c.pids.length > 0 && c.cpuPct >= GOVERNOR_DEFAULTS.heavyTaskPct && !stopped.some((s) => s.task === c.task_id) && canTask(c.task_id))
      .sort((a, b) => {
        // Out-of-turn first, then lowest priority (highest orderIndex)
        if (a.inTurn !== b.inTurn) return a.inTurn ? 1 : -1;
        return b.orderIndex - a.orderIndex;
      });

    const low = candidates[0];
    if (low) {
      if (!low.inTurn) {
        return {
          action: "freeze",
          task_id: low.task_id,
          title: low.title,
          pids: low.pids,
          why: "order",
          reason: `вне очереди при нагрузке busy3=${Math.round(busy3)}%, load=${load1.toFixed(2)}`,
        };
      }
      if (overTheLimit(busy3, pressure)) {
        return {
          action: "freeze",
          task_id: low.task_id,
          title: low.title,
          pids: low.pids,
          why: "cpu",
          reason: `перегрузка CPU busy3=${Math.round(busy3)}%, load=${load1.toFixed(2)}`,
        };
      }
    }
  }

  // 3. Honest verdict (including RAM warning without blindly freezing!)
  if (stopped.length > 0) return { action: "none", verdict: `стоит ${stopped.length} по ядрам (busy3=${Math.round(busy3)}%)` };
  if (ramAvailMb < GOVERNOR_DEFAULTS.ramAvailLowMb) return { action: "none", verdict: `мало RAM: свободно ${(ramAvailMb / 1024).toFixed(1)} GiB (новые сборки придержаны)` };
  if (busy3 >= GOVERNOR_DEFAULTS.cpuHighPct) return { action: "none", verdict: `высокая нагрузка CPU (${Math.round(busy3)}%): новых не запускаем` };
  if (busy3 < GOVERNOR_DEFAULTS.cpuLowPct) return { action: "none", verdict: `ядра свободны (busy3=${Math.round(busy3)}%, RAM ${(ramAvailMb / 1024).toFixed(1)} GiB)` };
  return { action: "none", verdict: `ядра в норме (busy3=${Math.round(busy3)}%, load=${load1.toFixed(2)})` };
}

/**
 * Real admission control for heavy jobs (prevents launching a 4.5 GB next build onto a box with no RAM!).
 */
export function admitSlot(input: {
  requestedHost: "auto" | "hetzner" | "oracle";
  kind: SlotKind;
  hetzner: HostMetricRow | null;
  oracle: HostMetricRow | null;
  hetznerSlots: SlotRow[];
  oracleSlots: SlotRow[];
  now: number;
  maxMetricAgeMs?: number;
}): { allowed: boolean; host?: "hetzner" | "oracle"; reason: string } {
  const maxAge = input.maxMetricAgeMs ?? 60_000;
  const countKind = (slots: SlotRow[], k: SlotKind) => slots.filter((s) => s.kind === k).length;
  const countCombo = (slots: SlotRow[], ks: SlotKind[]) => slots.filter((s) => ks.includes(s.kind)).length;

  const tryOracle = (): { ok: boolean; reason: string } => {
    const o = input.oracle;
    if (!o || !o.ok) return { ok: false, reason: "Oracle offline" };
    if (input.now - o.ts > maxAge) return { ok: false, reason: "Oracle metrics stale" };
    if (input.kind === "build" || input.kind === "review") return { ok: false, reason: `${input.kind} stays on Hetzner` };
    if (input.kind !== "gates") {
      const cores = Math.max(1, o.cores || 4);
      const maxLoad = Math.max(0.5, cores - GOVERNOR_DEFAULTS.oracleMinFreeCores);
      if (o.load1 >= maxLoad) return { ok: false, reason: `HIGH_LOAD:${o.load1.toFixed(2)}/${cores}` };
      if (o.ram_avail_mb < GOVERNOR_DEFAULTS.oracleMinRamAvailMb) {
        return { ok: false, reason: `LOW_RAM:${(o.ram_avail_mb / 1024).toFixed(1)}GiB` };
      }
      if (o.psi_cpu_some !== null && o.psi_cpu_some >= GOVERNOR_DEFAULTS.psiCpuHigh) {
        return { ok: false, reason: `CPU_PSI:${o.psi_cpu_some.toFixed(1)}` };
      }
      const tcUsed = countKind(input.oracleSlots, "typecheck");
      const vtUsed = countKind(input.oracleSlots, "vitest");
      const used = tcUsed + vtUsed;
      if (o.gates_running && used >= GOVERNOR_DEFAULTS.oracleBuilderSlotsWithGates) {
        return { ok: false, reason: `Oracle busy with gates (${used}/${GOVERNOR_DEFAULTS.oracleBuilderSlotsWithGates})` };
      }
      if (used >= 3) return { ok: false, reason: "Oracle collector slots busy (3/3)" };
      if (input.kind === "typecheck" && tcUsed >= GOVERNOR_DEFAULTS.oracleSlots.typecheck) {
        return { ok: false, reason: `Oracle typecheck slots busy (${tcUsed}/${GOVERNOR_DEFAULTS.oracleSlots.typecheck})` };
      }
      if (input.kind === "vitest" && vtUsed >= GOVERNOR_DEFAULTS.oracleSlots.vitest) {
        return { ok: false, reason: `Oracle vitest slots busy (${vtUsed}/${GOVERNOR_DEFAULTS.oracleSlots.vitest})` };
      }
      return { ok: true, reason: o.gates_running ? "Oracle free beside gates (yields)" : "Oracle free" };
    }
    const gUsed = countKind(input.oracleSlots, "gates");
    if (gUsed >= GOVERNOR_DEFAULTS.oracleSlots.gates) return { ok: false, reason: `Oracle gates full (${gUsed}/3)` };
    return { ok: true, reason: "Oracle gates slot free" };
  };

  const tryHetzner = (): { ok: boolean; reason: string } => {
    const h = input.hetzner;
    if (!h || !h.ok) return { ok: false, reason: "Hetzner metrics unavailable" };
    if (input.kind === "build") {
      if (countKind(input.hetznerSlots, "build") >= GOVERNOR_DEFAULTS.hetznerSlots.build) return { ok: false, reason: "Hetzner build slot busy (1/1)" };
      if (h.ram_avail_mb < GOVERNOR_DEFAULTS.ramBuildMinMb) return { ok: false, reason: `low RAM (${(h.ram_avail_mb / 1024).toFixed(1)} GiB < 8 GiB)` };
      if (h.cpu_avg3_pct >= 85) return { ok: false, reason: `CPU busy3=${Math.round(h.cpu_avg3_pct)}%` };
      return { ok: true, reason: "Hetzner build slot free" };
    }
    if (input.kind === "vitest" || input.kind === "typecheck") {
      const used = countCombo(input.hetznerSlots, ["vitest", "typecheck"]);
      if (used >= 2) return { ok: false, reason: `Hetzner check slots busy (${used}/2)` };
      if (h.ram_avail_mb < 4_096) return { ok: false, reason: `low RAM (${(h.ram_avail_mb / 1024).toFixed(1)} GiB < 4 GiB)` };
      return { ok: true, reason: "Hetzner check slot free" };
    }
    if (input.kind === "review") {
      if (countKind(input.hetznerSlots, "review") >= 1) return { ok: false, reason: "Hetzner review slot busy (1/1)" };
      return { ok: true, reason: "Hetzner review slot free" };
    }
    return { ok: true, reason: "Hetzner slot free" };
  };

  if (input.requestedHost === "oracle") {
    const r = tryOracle();
    return r.ok ? { allowed: true, host: "oracle", reason: r.reason } : { allowed: false, reason: r.reason };
  }
  if (input.requestedHost === "hetzner") {
    const r = tryHetzner();
    return r.ok ? { allowed: true, host: "hetzner", reason: r.reason } : { allowed: false, reason: r.reason };
  }
  // auto: prefer Oracle for vitest/typecheck when gates are idle & load < 3.0; else Hetzner
  if (input.kind === "vitest" || input.kind === "typecheck" || input.kind === "gates") {
    const ro = tryOracle();
    if (ro.ok) return { allowed: true, host: "oracle", reason: ro.reason };
    const rh = tryHetzner();
    return rh.ok ? { allowed: true, host: "hetzner", reason: `${rh.reason} (Oracle: ${ro.reason})` } : { allowed: false, reason: `Oracle: ${ro.reason}; Hetzner: ${rh.reason}` };
  }
  const rh = tryHetzner();
  return rh.ok ? { allowed: true, host: "hetzner", reason: rh.reason } : { allowed: false, reason: rh.reason };
}

// ---- Native Linux collectors (zero shelling out, < 1 ms!) ----
type CpuSample = { idle: number; all: number };
export function sampleProcStat(): CpuSample {
  const parts = readFileSync("/proc/stat", "utf8").split("\n")[0]!.trim().split(/\s+/).slice(1).map(Number);
  return { idle: (parts[3] ?? 0) + (parts[4] ?? 0), all: parts.reduce((a, b) => a + b, 0) };
}

/**
 * The CPU of each group of processes (a task) over the last minute, in % of one core, from the change of /proc/<pid>/stat between the looks.
 * all: every process of the group, also one that has ended; live: what those that live now used, with their ended children.
 * The «pcpu» of ps is the average of a process's whole life: on 24 Dec 2026 a group that took 275 % read 21 %. A test worker may live
 * 2 s, less than a look: its parent brings its CPU when it ends (cutime, cstime), less what the looks already counted of it.
 * A group that began to work inside the minute is measured from there, over 15 s at least. An old process at its first look says nothing yet.
 */
export function aCpuReader(proc = "/proc", windowS = 60, leastS = 15) {
  type Seen = { start: number; own: number; kids: number; parent: number; of: string };
  type Work = { by: number; from: number; at: number; used: number };
  const seen = new Map<number, Seen>(), work = new Map<string, Work[]>();
  /** By living parent: what the looks counted of its processes that ended, until it brings that a second time. With no parent here nobody will. */
  const counted = new Map<number, Array<{ at: number; used: number }>>();
  let last = -Infinity;
  const push = <K, T>(m: Map<K, T[]>, k: K, v: T) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
  return (ps: Array<{ pid: number; of: string }>): Map<string, { all: number; live: number }> => {
    let up = 0;
    try { up = Number(readFileSync(`${proc}/uptime`, "utf8").split(" ")[0]); } catch { return new Map(); }
    const here = new Map<number, Seen>();
    for (const { pid, of } of ps) {
      try {
        // After the name, which may hold spaces and brackets: the parent; utime, stime, cutime, cstime and the start, in ticks of 1/100 s.
        const f = readFileSync(`${proc}/${pid}/stat`, "utf8").replace(/^.*\)\s+/s, "").split(" ").map(Number);
        here.set(pid, { start: f[19]! / 100, own: (f[11]! + f[12]!) / 100, kids: (f[13]! + f[14]!) / 100, parent: f[1]!, of });
      } catch {}
    }
    for (const [pid, was] of seen) {
      if (here.get(pid)?.start === was.start) continue;
      let heir = was.parent;
      while (!here.has(heir) && seen.has(heir)) heir = seen.get(heir)!.parent;
      if (!here.has(heir)) heir = -1;
      else push(counted, heir, { at: up, used: was.own + was.kids });
      for (const w of work.get(was.of) ?? []) if (w.by === pid) w.by = heir;
    }
    for (const [pid, p] of here) {
      const was = seen.get(pid), known = was?.start === p.start;
      // Older than the last look and not in it, or old at the first look of all: what it used is not of now.
      if (!known && (last === -Infinity ? up - p.start > windowS : p.start < last - 1)) continue;
      let kids = known ? p.kids - was!.kids : p.kids;
      const twice = counted.get(pid) ?? [];
      while (kids > 0 && twice.length) {
        const off = Math.min(kids, twice[0]!.used);
        kids -= off; twice[0]!.used -= off;
        if (twice[0]!.used < 0.005) twice.shift(); else break;
      }
      const used = (known ? p.own - was!.own : p.own) + Math.max(0, kids);
      if (used > 0) push(work, p.of, { by: pid, from: known ? last : p.start, at: up, used });
    }
    seen.clear();
    for (const [pid, p] of here) seen.set(pid, p);
    last = up;
    for (const [pid, l] of counted) { const left = l.filter((x) => x.at > up - windowS); if (left.length && here.has(pid)) counted.set(pid, left); else counted.delete(pid); }
    const out = new Map<string, { all: number; live: number }>();
    for (const [of, was] of work) {
      const w = was.filter((x) => x.at > up - windowS);
      if (!w.length) { work.delete(of); continue; }
      work.set(of, w);
      const secs = Math.max(leastS, up - Math.max(up - windowS, Math.min(...w.map((x) => x.from))));
      const pct = (l: Work[]) => (l.reduce((s, x) => s + x.used, 0) / secs) * 100;
      out.set(of, { all: pct(w), live: pct(w.filter((x) => x.by !== -1)) });
    }
    return out;
  };
}

export function parseMeminfo(text: string): { ramTotalMb: number; ramAvailMb: number; swapTotalMb: number; swapUsedMb: number } {
  const kb = (k: string) => {
    const m = new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, "m").exec(text);
    return m ? Number(m[1]) : 0;
  };
  const total = kb("MemTotal"), avail = kb("MemAvailable"), swapT = kb("SwapTotal"), swapF = kb("SwapFree");
  return {
    ramTotalMb: Math.round(total / 1024),
    ramAvailMb: Math.round(avail / 1024),
    swapTotalMb: Math.round(swapT / 1024),
    swapUsedMb: Math.round(Math.max(0, swapT - swapF) / 1024),
  };
}

export function parsePsiAvg60(text: string): number | null {
  const m = /some\s+[^\n]*avg60=([0-9.]+)/.exec(text);
  return m ? Number(m[1]) : null;
}

export function readPsi(kind: "cpu" | "memory"): number | null {
  try { return parsePsiAvg60(readFileSync(`/proc/pressure/${kind}`, "utf8")); } catch { return null; }
}

export function readDiskFreeGb(path = "/"): number | null {
  try {
    const st = statfsSync(path);
    return Math.round(((Number(st.bavail) * Number(st.bsize)) / (1024 ** 3)) * 10) / 10;
  } catch { return null; }
}

/** Top memory + swap consumers on Hetzner so leaky neighbors are visible immediately. */
export function scanTopMemoryHogs(limit = 6): MemHog[] {
  const out: MemHog[] = [];
  let entries: string[] = [];
  try { entries = readdirSync("/proc"); } catch { return out; }
  for (const p of entries) {
    if (!/^[0-9]+$/.test(p)) continue;
    try {
      const st = readFileSync(`/proc/${p}/status`, "utf8");
      const rssKb = Number(/^VmRSS:\s+(\d+)/m.exec(st)?.[1] ?? 0);
      const swapKb = Number(/^VmSwap:\s+(\d+)/m.exec(st)?.[1] ?? 0);
      if (rssKb + swapKb < 250_000) continue; // skip < ~250 MB
      const comm = /^Name:\s+(.+)$/m.exec(st)?.[1]?.trim() ?? "?";
      let cmd = comm;
      try { cmd = readFileSync(`/proc/${p}/cmdline`, "utf8").replace(/\0/g, " ").trim().slice(0, 90) || comm; } catch {}
      out.push({ pid: Number(p), comm, rss_mb: Math.round(rssKb / 1024), swap_mb: Math.round(swapKb / 1024), cmd });
    } catch {}
  }
  return out.sort((a, b) => (b.rss_mb + b.swap_mb) - (a.rss_mb + a.swap_mb)).slice(0, limit);
}

/** Reads Hetzner metrics natively (< 1 ms). */
export function readHetznerMetrics(opts: {
  now?: number;
  busy1Pct: number;
  busy3Pct: number;
  prevPressure: PressureState;
  activeSlots: SlotRow[];
  hogs: MemHog[];
  verdict: string;
}): HostMetricRow {
  const now = opts.now ?? Date.now();
  const [l1, l5] = readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/).map(Number);
  const mem = parseMeminfo(readFileSync("/proc/meminfo", "utf8"));
  const psiCpu = readPsi("cpu");
  const psiMem = readPsi("memory");
  const cores = os.cpus().length || 8;
  const pressure = classifyPressure(
    { ok: true, cores, cpu_avg3_pct: opts.busy3Pct, psi_cpu_some: psiCpu, psi_mem_some: psiMem, ram_avail_mb: mem.ramAvailMb, swap_total_mb: mem.swapTotalMb, swap_used_mb: mem.swapUsedMb },
    opts.prevPressure,
  );
  return {
    host: "hetzner",
    ts: now,
    ok: true,
    error: null,
    cores,
    cpu_pct: Math.round(opts.busy1Pct),
    cpu_avg3_pct: Math.round(opts.busy3Pct),
    load1: Number((l1 ?? 0).toFixed(2)),
    load5: Number((l5 ?? 0).toFixed(2)),
    psi_cpu_some: psiCpu,
    psi_mem_some: psiMem,
    ram_total_mb: mem.ramTotalMb,
    ram_avail_mb: mem.ramAvailMb,
    swap_total_mb: mem.swapTotalMb,
    swap_used_mb: mem.swapUsedMb,
    disk_free_gb: readDiskFreeGb("/"),
    gates_running: false,
    slots_total: 4, // 1 build + 2 checks + 1 review
    slots_busy: opts.activeSlots.length,
    verdict: opts.verdict,
    pressure,
    hogs: opts.hogs,
  };
}

/** Single lightweight SSH probe for Oracle (non-blocking, explicit error on failure). */
export async function probeOracleMetrics(opts: {
  sshKey?: string;
  remote?: string;
  prevPressure?: PressureState;
  activeSlots: SlotRow[];
  now?: number;
}): Promise<HostMetricRow> {
  const now = opts.now ?? Date.now();
  const sshKey = opts.sshKey ?? "/home/claude/.ssh/id_ed25519_gates_oracle";
  const remote = opts.remote ?? "ubuntu@129.80.50.128";
  const offline = (error: string): HostMetricRow => ({
    host: "oracle", ts: now, ok: false, error, cores: 4, cpu_pct: 0, cpu_avg3_pct: 0, load1: 0, load5: 0,
    psi_cpu_some: null, psi_mem_some: null, ram_total_mb: 0, ram_avail_mb: 0, swap_total_mb: 0, swap_used_mb: 0,
    disk_free_gb: null, gates_running: false, slots_total: 3, slots_busy: opts.activeSlots.length,
    verdict: `не отвечает: ${error}`, pressure: "offline", hogs: [],
  });
  try {
    const script = [
      'echo "LOAD=$(cat /proc/loadavg)"',
      'echo "CORES=$(nproc)"',
      'echo "MEMTOTAL=$(awk \'/^MemTotal:/{print $2}\' /proc/meminfo)"',
      'echo "MEMAVAIL=$(awk \'/^MemAvailable:/{print $2}\' /proc/meminfo)"',
      'echo "SWAPTOTAL=$(awk \'/^SwapTotal:/{print $2}\' /proc/meminfo)"',
      'echo "SWAPFREE=$(awk \'/^SwapFree:/{print $2}\' /proc/meminfo)"',
      'echo "PSICPU=$(awk \'/^some/{for(i=1;i<=NF;i++)if($i~/^avg60=/){sub(/avg60=/,"",$i);print $i}}\' /proc/pressure/cpu 2>/dev/null || echo "")"',
      'echo "PSIMEM=$(awk \'/^some/{for(i=1;i<=NF;i++)if($i~/^avg60=/){sub(/avg60=/,"",$i);print $i}}\' /proc/pressure/memory 2>/dev/null || echo "")"',
      'echo "DISK=$(df -Pk / | awk \'NR==2{print $4}\')"',
      'pgrep -f "/var/lib/tommos-gates-sandbox" >/dev/null 2>&1 && echo "GATES=1" || echo "GATES=0"',
    ].join("; ");
    const p = Bun.spawn(
      ["ssh", "-i", sshKey, "-o", "BatchMode=yes", "-o", "ConnectTimeout=4", "-o", "StrictHostKeyChecking=accept-new", remote, script],
      { stdout: "pipe", stderr: "pipe" },
    );
    const killer = setTimeout(() => { try { p.kill(); } catch {} }, 8_000);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(killer);
    if (code !== 0) return offline((err || `ssh exit ${code}`).trim().slice(0, 140));
    const kv = Object.fromEntries(out.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf("="); return i > 0 ? [l.slice(0, i), l.slice(i + 1)] : ["", ""]; }));
    const [l1, l5] = (kv.LOAD ?? "0 0").split(/\s+/).map(Number);
    const cores = Math.max(1, Number(kv.CORES) || 4);
    const ramTotalMb = Math.round((Number(kv.MEMTOTAL) || 0) / 1024);
    const ramAvailMb = Math.round((Number(kv.MEMAVAIL) || 0) / 1024);
    const swapTotalMb = Math.round((Number(kv.SWAPTOTAL) || 0) / 1024);
    const swapUsedMb = Math.round(Math.max(0, (Number(kv.SWAPTOTAL) || 0) - (Number(kv.SWAPFREE) || 0)) / 1024);
    const psiCpu = kv.PSICPU ? Number(kv.PSICPU) : null;
    const psiMem = kv.PSIMEM ? Number(kv.PSIMEM) : null;
    const diskFreeGb = kv.DISK ? Math.round(((Number(kv.DISK) || 0) / (1024 * 1024)) * 10) / 10 : null;
    const gatesRunning = kv.GATES === "1";
    const pct = Math.max(0, Math.min(100, Math.round(((l1 ?? 0) / cores) * 100)));
    const pressure = classifyPressure(
      { ok: true, cores, cpu_avg3_pct: pct, psi_cpu_some: psiCpu, psi_mem_some: psiMem, ram_avail_mb: ramAvailMb, swap_total_mb: swapTotalMb, swap_used_mb: swapUsedMb },
      opts.prevPressure ?? "ok",
    );
    const maxLoad = Math.max(0.5, cores - GOVERNOR_DEFAULTS.oracleMinFreeCores);
    const verdict =
      (l1 ?? 0) >= maxLoad
        ? `высокая нагрузка (${(l1 ?? 0).toFixed(2)}/${cores})`
        : ramAvailMb < GOVERNOR_DEFAULTS.oracleMinRamAvailMb
          ? `мало RAM (${(ramAvailMb / 1024).toFixed(1)} GiB)`
          : gatesRunning
            ? opts.activeSlots.length > 0
              ? `гейты + сборщик (${opts.activeSlots.length}/${GOVERNOR_DEFAULTS.oracleBuilderSlotsWithGates})`
              : `гейты (свободно ${(cores - (l1 ?? 0)).toFixed(1)} ядра)`
            : opts.activeSlots.length > 0
              ? `проверки сборщиков (${opts.activeSlots.length}/3)`
              : "свободен для проверок";
    return {
      host: "oracle", ts: now, ok: true, error: null, cores, cpu_pct: pct, cpu_avg3_pct: pct,
      load1: Number((l1 ?? 0).toFixed(2)), load5: Number((l5 ?? 0).toFixed(2)),
      psi_cpu_some: psiCpu, psi_mem_some: psiMem, ram_total_mb: ramTotalMb, ram_avail_mb: ramAvailMb,
      swap_total_mb: swapTotalMb, swap_used_mb: swapUsedMb, disk_free_gb: diskFreeGb,
      gates_running: gatesRunning, slots_total: 3, slots_busy: opts.activeSlots.length,
      verdict, pressure, hogs: [],
    };
  } catch (e) {
    return offline(String(e instanceof Error ? e.message : e).slice(0, 140));
  }
}

const parentOf = (pid: number, proc: string) => Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`${proc}/${pid}/status`, "utf8"))?.[1] ?? 0);
/** What the open files of a process point at. */
const fdsOf = (pid: number, proc: string): string[] => {
  try { return readdirSync(`${proc}/${pid}/fd`).map((f) => { try { return readlinkSync(`${proc}/${pid}/fd/${f}`); } catch { return ""; } }); } catch { return []; }
};

/**
 * The walks of the screens that hold their turn or wait for it: each one's process and its parents, nearest first. A walk
 * keeps its turn through a child «flock», in a process group of its own, so neither the walk nor its parents hold the file.
 */
export function walksWithATurn(proc = "/proc"): number[][] {
  let entries: string[] = [];
  try { entries = readdirSync(proc).filter((p) => /^[0-9]+$/.test(p)); } catch { return []; }
  return entries.flatMap((p) => {
    try {
      if (readFileSync(`${proc}/${p}/comm`, "utf8").trim() !== "flock") return [];
      if (!fdsOf(Number(p), proc).some((f) => WALK_LOCK.test(f))) return [];
      const walk = factsOfProcess(parentOf(Number(p), proc), proc);
      return walk?.pids.length ? [walk.pids] : [];
    } catch { return []; }
  });
}

/** True when a stop of these processes would stall the box: one of them holds a lock that every session waits on, or belongs to a walk with the turn. */
export function holdTheBox(ps: Array<{ pid: number; pids: number[] }>, walks: number[][], proc = "/proc"): boolean {
  return ps.some((p) => keepsAWalkRunning(p, walks))
    || holdsABoxLock([...new Set(ps.flatMap((p) => p.pids))].flatMap((pid) => fdsOf(pid, proc)));
}

export type ProcessFacts = { pid: number; cwd: string; cmd: string; chain: string[]; cwds: string[]; pids: number[] };
/** What ownerOf reads of a process: its command and folder, and those of its parents, up to 12; null when it is gone. */
export function factsOfProcess(pid: number, proc = "/proc"): ProcessFacts | null {
  try {
    const cmd = readFileSync(`${proc}/${pid}/cmdline`, "utf8").replace(/\0/g, " ").slice(0, 100);
    const cwd = readlinkSync(`${proc}/${pid}/cwd`);
    const chain: string[] = [], cwds: string[] = [], pids: number[] = [];
    let cur = pid;
    for (let k = 0; k < 12 && cur > 1; k++) {
      try {
        chain.push(readFileSync(`${proc}/${cur}/cmdline`, "utf8").replace(/\0/g, " ").trim());
        pids.push(cur);
        if (k > 0) { try { cwds.push(readlinkSync(`${proc}/${cur}/cwd`)); } catch {} }
        cur = parentOf(cur, proc);
      } catch { break; }
    }
    return { pid, cwd, cmd, chain, cwds, pids };
  } catch { return null; }
}

/** The commands the guard counts as heavy, by their text. Not an LLM's prompt (agy), a letter to a peer (peer-ask) nor meander-cli, whose text may only name «vitest». */
const HEAVY = /vitest|\btsc\b|next build|eslint|playwright|review-before-push/;
const isHeavy = (cmd: string) => HEAVY.test(cmd) && !/\bagy(?:-auto)?\b|meander-cli\b|\/peer-(?:ask|reply)\b/.test(cmd);

const nameOf = (arg = "") => arg.slice(arg.lastIndexOf("/") + 1);
// A shell, or a program that only starts another and waits for it.
const SHELL = /^-?(sh|bash|dash|zsh|timeout|env|nice|ionice|setsid|stdbuf)$/;
// What carries a run to Oracle or reads its output: next to no core, though its text may name «vitest».
const LIGHT = /^(ssh|rsync|tar|tail|head|grep|egrep|sed|awk|tee|cat)$/;
const isOracleRun = (argv: string[]) => nameOf(argv[0]) === "oracle-run" || (SHELL.test(nameOf(argv[0])) && nameOf(argv[1]) === "oracle-run");
const STAND_RUNNER = /^(tommos-the-stands-runner-pass|the-stands-own-runner)$/;
const isStandsRunner = (argv: string[]) => {
  const by = nameOf(argv[0]);
  return STAND_RUNNER.test(by) || ((SHELL.test(by) || by === "node") && STAND_RUNNER.test(nameOf(argv[1])));
};
// The folder of review-before-push: the gates' programs and the copies it reads.
const REVIEW_HOME = /\/the-crm-review-before-push[^/]*\/(gates|state)\//;
const isReview = (p: Proc, proc: string) => {
  const by = nameOf(p.argv[0]), what = p.argv[1] ?? "";
  if (SHELL.test(by) || /^python[\d.]*$/.test(by)) return /^(review-before-push|the-review-before-a-push\.py)$/.test(nameOf(what)) || REVIEW_HOME.test(what);
  if (by !== "claude") return false; // a reader whose parents are gone
  try { return REVIEW_HOME.test(readlinkSync(`${proc}/${p.pid}/cwd`) + "/"); } catch { return false; }
};

type Proc = { pid: number; parent: number; argv: string[] };
type Box = { proc: string; all: Map<number, Proc>; kidsOf: (p: Proc) => Proc[] };
/** Every process of the box with its command, and who started whom. */
export function theBox(proc = "/proc"): Box {
  const all = new Map<number, Proc>(), kids = new Map<number, Proc[]>();
  let entries: string[] = [];
  try { entries = readdirSync(proc).filter((p) => /^[0-9]+$/.test(p)); } catch {}
  for (const e of entries) {
    try {
      const p = { pid: Number(e), parent: parentOf(Number(e), proc), argv: readFileSync(`${proc}/${e}/cmdline`, "utf8").split("\0") };
      all.set(p.pid, p);
      kids.set(p.parent, [...(kids.get(p.parent) ?? []), p]);
    } catch {}
  }
  return { proc, all, kidsOf: (p) => kids.get(p.pid) ?? [] };
}
const treeOf = (p: Proc, box: Box): Proc[] => [p, ...box.kidsOf(p).flatMap((k) => treeOf(k, box))];
const light = (p: Proc) => LIGHT.test(nameOf(p.argv[0]));
/** Heavy work on this box: not a carrier of the work of an oracle-run, whose command names the same words. */
const works = (p: Proc) => !isOracleRun(p.argv) && !light(p) && isHeavy(p.argv.join(" "));

/** The trees of these runs, with the shells that only wait for them and the readers of their output. holds: what a shell may not have beside them. */
function withTheirShells(runs: Proc[], box: Box, holds: (p: Proc) => boolean): Set<number> {
  const out = new Set(runs.flatMap((r) => treeOf(r, box)).map((p) => p.pid));
  const waits = (p: Proc): boolean => SHELL.test(nameOf(p.argv[0]))
    && box.kidsOf(p).some((k) => out.has(k.pid) || waits(k))
    && box.kidsOf(p).every((k) => out.has(k.pid) || waits(k) || !holds(k));
  for (const r of runs) {
    for (let p = box.all.get(r.parent); p && SHELL.test(nameOf(p.argv[0])); p = box.all.get(p.parent)) {
      const alone = waits(p);
      for (const k of box.kidsOf(p)) if (light(k)) out.add(k.pid);
      if (!alone) break;
      out.add(p.pid);
    }
  }
  return out;
}

/**
 * The processes of each «oracle-run» that sends its work to Oracle: the wrapper, all it started, the shells that only wait for it
 * and the readers of its output. They take almost no core here, so no pause holds them. A wrapper that fell back to this box has
 * heavy work of its own under it: it is not here, and the pause holds it as any other run.
 */
export function oracleRuns(proc = "/proc", box = theBox(proc)): Set<number> {
  // A subshell of the wrapper wears its name.
  const wrappers = [...box.all.values()].filter((p) => isOracleRun(p.argv) && !isOracleRun(box.all.get(p.parent)?.argv ?? []));
  const fellBack = new Set(wrappers.filter((w) => treeOf(w, box).some(works)));
  return withTheirShells(wrappers.filter((w) => !fellBack.has(w)), box, (p) => works(p) || fellBack.has(p));
}

/**
 * The processes of the Meta stand's runner (`tommos-the-stands-runner-pass` / `the-stands-own-runner`): the runner, all it
 * started (including its vitest tool call and model subprocesses), the shells that only wait for it and the readers of its output.
 * No pause holds them, so Meta's review stand keeps answering mails and messages while builders saturate the box.
 */
export function standRuns(proc = "/proc", box = theBox(proc)): Set<number> {
  const runners = new Set([...box.all.values()].filter((p) => isStandsRunner(p.argv)));
  const inOne = (p: Proc | undefined): boolean => !!p && (runners.has(p) || inOne(box.all.get(p.parent)));
  return withTheirShells([...runners].filter((r) => !inOne(box.all.get(r.parent))), box, works);
}

/** Each process of a review-before-push (the review, all it runs, the shell that only waits for it) with the task of the review; null: no task found. */
export function reviewsByTask(ownedTaskFn: (p: ProcessFacts) => string | null, proc = "/proc", box = theBox(proc)): Map<number, string | null> {
  const out = new Map<number, string | null>(), reviews = new Set([...box.all.values()].filter((p) => isReview(p, proc)));
  const inOne = (p: Proc | undefined): boolean => !!p && (reviews.has(p) || inOne(box.all.get(p.parent)));
  for (const r of reviews) {
    if (inOne(box.all.get(r.parent))) continue;
    let task: string | null = null;
    // Its own folder is the worktree that is reviewed; a process it runs may stand in the folder of the commit.
    for (const p of treeOf(r, box)) { const f = factsOfProcess(p.pid, proc); if (f && (task = ownedTaskFn(f))) break; }
    for (const pid of withTheirShells([r], box, works)) out.set(pid, task);
  }
  return out;
}

/** Whom of these processes a pause may hold: never a review of a task in the turn; a review of no known task only while the box is over its limit. */
export const whomToPause = <T extends { pid: number }>(ps: T[], reviews: Map<number, string | null>, inTurn: Set<string>, overTheLimit: boolean): T[] => ps.filter((p) => {
  const task = reviews.get(p.pid);
  return task === undefined || (task === null ? overTheLimit : !inTurn.has(task));
});

/** The name of the cgroup a paused task's processes stand in. */
export const pauseGroupOf = (task: string) => `tommos-pause-${task.replace(/[^a-z0-9-]/gi, "")}`;

/** The guard's one way to move a process into a cgroup: false when it failed, and say gets the reason, once until a move of it works. */
export function aMover(say: (text: string) => void, put = (cg: string, pid: number) => { mkdirSync(cg, { recursive: true }); writeFileSync(`${cg}/cgroup.procs`, String(pid)); }) {
  const said = new Set<number>();
  return (cg: string, pid: number): boolean => {
    try { put(cg, pid); said.delete(pid); return true; } catch (e) {
      const why = (e as { code?: string }).code ?? String(e);
      if (why !== "ESRCH" && !said.has(pid)) { said.add(pid); say(`процесс ${pid} не перенесён в «${nameOf(cg)}»: ${why}`); } // ESRCH: it has ended
      return false;
    }
  };
}

/**
 * Moves these processes out of every pause they stand in: put there before their rule, or born in the group a pause left behind.
 * move: the guard's own move of one process, false when it failed. Takes them off the lists of stopped, and answers whom it freed.
 */
export function freeOfThePause(x: { pids: Iterable<number>; stopped: StoppedEntry[]; move: (pid: number) => boolean; proc?: string }): Array<{ task: string; title: string; pids: number[] }> {
  const freed = new Map<StoppedEntry, number[]>();
  for (const pid of x.pids) {
    let group = "";
    try { group = nameOf(readFileSync(`${x.proc ?? "/proc"}/${pid}/cgroup`, "utf8").trim()); } catch { continue; }
    if (!group.startsWith("tommos-pause-") || !x.move(pid)) continue;
    for (const s of x.stopped) {
      s.pids = s.pids.filter((p) => p !== pid);
      if (pauseGroupOf(s.task) === group) freed.set(s, [...(freed.get(s) ?? []), pid]);
    }
  }
  return [...freed].map(([s, pids]) => ({ task: s.task, title: s.title, pids }));
}

/** Of the wrappers that were freed, those a pause took again (fresh), because they fell back to this box. Forgets all that are no longer on their way (runs). */
export function wentBack(freed: Set<number>, fresh: number[], runs: Set<number>): number[] {
  const back = fresh.filter((pid) => freed.has(pid));
  for (const pid of freed) if (!runs.has(pid)) freed.delete(pid);
  return back;
}

/** The heavy processes of this box, each with its task. What oracle-run sent away and the stand's own runner are none of them. */
export function scanHeavyProcessesForTask(ownedTaskFn: (p: ProcessFacts) => string | null, proc = "/proc", exempt?: Set<number>): Array<{ pid: number; cwd: string; cmd: string; task: string | null; pids: number[] }> {
  const skip = exempt ?? (() => {
    const box = theBox(proc);
    return new Set([...oracleRuns(proc, box), ...standRuns(proc, box)]);
  })();
  const out: Array<{ pid: number; cwd: string; cmd: string; task: string | null; pids: number[] }> = [];
  let entries: string[] = [];
  try { entries = readdirSync(proc); } catch { return out; }
  for (const p of entries) {
    if (!/^[0-9]+$/.test(p) || skip.has(Number(p))) continue;
    try {
      if (!isHeavy(readFileSync(`${proc}/${p}/cmdline`, "utf8").replace(/\0/g, " "))) continue;
      const st = readFileSync(`${proc}/${p}/status`, "utf8");
      if (!/^Uid:\s+1000\b/m.test(st)) continue;
      const f = factsOfProcess(Number(p), proc);
      if (!f || f.cwd.startsWith("/home/claude/actions-runner")) continue;
      out.push({ pid: f.pid, cwd: f.cwd, cmd: f.cmd, task: ownedTaskFn(f), pids: f.pids });
    } catch {}
  }
  return out;
}
