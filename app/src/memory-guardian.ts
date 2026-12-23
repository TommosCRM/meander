/**
 * Meander v2 — Memory Guardian & Smart Host Alerts.
 *
 * Replaces the standalone cron script `the-memory-watch.py` with one reliable,
 * persisted, hysteresis-protected subsystem inside `meander.service`:
 *   1. Smart alerts (Web Push + Telegram for critical/disk/recovery):
 *      - Zero spam on old swapped pages when RAM is plentiful (swap=99% with 33G free & PSI=0.09 -> silent!).
 *      - WARNING (12h cooldown): swap >= 90% AND RAM free < 16 GiB.
 *      - CRITICAL (1h cooldown + RECOVERED): RAM free < 8 GiB OR PSI mem avg60 >= 10 OR oom_kill delta > 0.
 *      - DISK LOW (6h cooldown + RECOVERED): disk free < 10 GiB.
 *   2. Runaway process watchdog (uid == current user only; never touches root/Docker, actions-runner, or box locks):
 *      - `next dev` / `next-server`: RSS+Swap > 6144 MB OR uptime > 60 min.
 *      - `vitest run`: worked > 45 min. The minutes in which Meander had frozen it do not count, and a frozen run is never stopped for time.
 *      - Stops process group (SIGTERM -> async 10s wait -> SIGKILL), logs to SQLite events + ~/.the-memory-watch.log.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HostMetricRow, MemHog } from "./db";
import { holdsABoxLock } from "../../daemon/the-pause.mjs";

export const GUARDIAN_DEFAULTS = {
  // Runaway process limits (matching proven the-memory-watch.py defaults)
  devMaxMb: 6_144,
  devMaxMin: 60,
  vitestMaxMin: 45,
  // Smart alert thresholds with hysteresis
  warnRamAvailMb: 16_384,   // warn only if swap >= 90% AND RAM free < 16 GiB
  warnExitRamMb: 18_432,
  warnSwapPct: 90,
  warnExitSwapPct: 80,
  critRamAvailMb: 8_192,    // critical: < 8 GiB free RAM
  critExitRamMb: 10_240,
  critPsiMem: 10,           // critical: real Linux memory thrashing (avg60 >= 10)
  critExitPsiMem: 5,
  diskLowGb: 10,
  diskExitGb: 15,
  // Cooldowns
  warnCooldownMs: 12 * 3600_000,
  critCooldownMs: 3600_000,
  diskCooldownMs: 6 * 3600_000,
};

export type AlertLevel = "ok" | "warn" | "critical";

export type HostAlertState = {
  level: AlertLevel;
  lastAlertAt: number;
  diskLow: boolean;
  lastDiskAlertAt: number;
  lastOomCount: number | null;
};

export type GuardianState = Record<string, HostAlertState>;

export type AlertNotification = {
  host: string;
  severity: "warn" | "critical" | "recovered";
  kind: "memory_warn" | "memory_critical" | "memory_recovered" | "disk_low" | "disk_recovered";
  sendTelegram: boolean;
  title: string;
  body: string;
};

const defaultHostState = (): HostAlertState => ({
  level: "ok",
  lastAlertAt: 0,
  diskLow: false,
  lastDiskAlertAt: 0,
  lastOomCount: null,
});

function formatHogs(hogs: MemHog[]): string {
  if (!hogs.length) return "";
  return "\nТоп памяти:\n" + hogs.slice(0, 3).map((h) => {
    const sw = h.swap_mb > 0 ? ` + ${h.swap_mb}MB swap` : "";
    return `- ${h.comm} (pid ${h.pid}): ${h.rss_mb}MB RSS${sw}`;
  }).join("\n");
}

/**
 * Pure alert evaluator with hysteresis, cooldowns, and OOM delta tracking.
 * Guaranteed zero spam when swap is high solely due to idle pages with plenty of free RAM.
 */
export function evaluateHostAlerts(input: {
  metric: HostMetricRow;
  prev: HostAlertState | undefined;
  oomKillTotal: number | null;
  now: number;
}): { next: HostAlertState; alerts: AlertNotification[] } {
  const { metric: m, oomKillTotal, now } = input;
  const prev = input.prev ? { ...input.prev } : defaultHostState();
  const next: HostAlertState = { ...prev };
  const alerts: AlertNotification[] = [];

  if (!m.ok) return { next, alerts };

  // Compute fresh OOM-kill delta (first sample initializes baseline, never fires spuriously).
  let oomDelta = 0;
  if (oomKillTotal !== null) {
    if (prev.lastOomCount !== null && oomKillTotal > prev.lastOomCount) {
      oomDelta = oomKillTotal - prev.lastOomCount;
    }
    next.lastOomCount = oomKillTotal;
  }

  const swapPct = m.swap_total_mb > 0 ? (m.swap_used_mb / m.swap_total_mb) * 100 : 0;
  const ramGb = (m.ram_avail_mb / 1024).toFixed(1);
  const swapInfo = m.swap_total_mb > 0 ? `, swap ${(m.swap_used_mb / 1024).toFixed(1)}/${(m.swap_total_mb / 1024).toFixed(1)} ГБ (${Math.round(swapPct)}%)` : "";
  const psiInfo = m.psi_mem_some !== null ? `, PSI mem ${m.psi_mem_some}` : "";
  const hostLabel = m.host.toUpperCase();

  // ---- Memory / Swap / PSI / OOM evaluation with hysteresis ----
  const critReasons: string[] = [];
  if (m.ram_avail_mb < GUARDIAN_DEFAULTS.critRamAvailMb) critReasons.push(`свободно ${ramGb} ГБ RAM (< 8 ГБ)`);
  if (m.psi_mem_some !== null && m.psi_mem_some >= GUARDIAN_DEFAULTS.critPsiMem) critReasons.push(`PSI mem ${m.psi_mem_some} (>= 10, трэшинг памяти)`);
  if (oomDelta > 0) critReasons.push(`ядро выполнило OOM-kill (+${oomDelta})`);

  const critClear =
    m.ram_avail_mb >= GUARDIAN_DEFAULTS.critExitRamMb &&
    (m.psi_mem_some === null || m.psi_mem_some < GUARDIAN_DEFAULTS.critExitPsiMem) &&
    oomDelta === 0;

  const warnHit =
    swapPct >= GUARDIAN_DEFAULTS.warnSwapPct &&
    m.ram_avail_mb < GUARDIAN_DEFAULTS.warnRamAvailMb;
  const warnClear =
    m.ram_avail_mb >= GUARDIAN_DEFAULTS.warnExitRamMb ||
    swapPct < GUARDIAN_DEFAULTS.warnExitSwapPct;

  let desired: AlertLevel = prev.level;
  if (critReasons.length > 0) desired = "critical";
  else if (prev.level === "critical" && !critClear) desired = "critical";
  else if (warnHit) desired = "warn";
  else if (prev.level === "warn" && !warnClear) desired = "warn";
  else desired = "ok";

  if (desired === "critical") {
    const escalated = prev.level !== "critical";
    const cooledDown = now - prev.lastAlertAt >= GUARDIAN_DEFAULTS.critCooldownMs;
    if (escalated || cooledDown || oomDelta > 0) {
      alerts.push({
        host: m.host,
        severity: "critical",
        kind: "memory_critical",
        sendTelegram: true,
        title: `Meander: CRITICAL память на ${hostLabel}`,
        body: `[${hostLabel}] ${critReasons.join("; ")}${swapInfo}${psiInfo}.${formatHogs(m.hogs)}`,
      });
      next.lastAlertAt = now;
    }
  } else if (desired === "warn") {
    const escalated = prev.level === "ok";
    const cooledDown = now - prev.lastAlertAt >= GUARDIAN_DEFAULTS.warnCooldownMs;
    if (escalated || cooledDown) {
      alerts.push({
        host: m.host,
        severity: "warn",
        kind: "memory_warn",
        sendTelegram: false,
        title: `Meander: память на ${hostLabel} под давлением`,
        body: `[${hostLabel}] Свободно ${ramGb} ГБ RAM${swapInfo}${psiInfo}.${formatHogs(m.hogs)}`,
      });
      next.lastAlertAt = now;
    }
  } else if (prev.level === "critical") {
    alerts.push({
      host: m.host,
      severity: "recovered",
      kind: "memory_recovered",
      sendTelegram: true,
      title: `Meander: память на ${hostLabel} в норме`,
      body: `[${hostLabel}] Восстановлено: свободно ${ramGb} ГБ RAM${swapInfo}${psiInfo}.`,
    });
    next.lastAlertAt = now;
  }
  next.level = desired;

  // ---- Disk space check ----
  if (m.disk_free_gb !== null) {
    if (m.disk_free_gb < GUARDIAN_DEFAULTS.diskLowGb) {
      const entered = !prev.diskLow;
      const cooledDown = now - prev.lastDiskAlertAt >= GUARDIAN_DEFAULTS.diskCooldownMs;
      if (entered || cooledDown) {
        alerts.push({
          host: m.host,
          severity: "critical",
          kind: "disk_low",
          sendTelegram: true,
          title: `Meander: мало места на диске ${hostLabel}`,
          body: `[${hostLabel}] Свободно ${m.disk_free_gb} ГБ на / (< ${GUARDIAN_DEFAULTS.diskLowGb} ГБ).`,
        });
        next.lastDiskAlertAt = now;
      }
      next.diskLow = true;
    } else if (prev.diskLow && m.disk_free_gb >= GUARDIAN_DEFAULTS.diskExitGb) {
      alerts.push({
        host: m.host,
        severity: "recovered",
        kind: "disk_recovered",
        sendTelegram: true,
        title: `Meander: диск ${hostLabel} в норме`,
        body: `[${hostLabel}] Свободно ${m.disk_free_gb} ГБ на /.`,
      });
      next.diskLow = false;
      next.lastDiskAlertAt = now;
    }
  }

  return { next, alerts };
}

/** Reads Linux `oom_kill` cumulative counter from /proc/vmstat (< 0.1ms, no root required). */
export function parseOomKillCount(vmstatText: string): number | null {
  const m = /^oom_kill\s+(\d+)/m.exec(vmstatText);
  return m ? Number(m[1]) : null;
}

export function readOomKillCount(): number | null {
  try { return parseOomKillCount(readFileSync("/proc/vmstat", "utf8")); } catch { return null; }
}

export type ProcRow = {
  pid: number;
  pgid: number;
  startMs: number;
  mb: number;
  cmd: string;
  cwd: string;
  locked: boolean;
  /** Its cgroup is frozen now: Meander paused it for the cores. */
  frozen?: boolean;
};

/** How long each run (by its pid) worked: the time since the watchdog first saw it, without the time it stood frozen. */
export type RunsBook = { at: number; runs: Record<string, { startMs: number; workedMs: number; frozen: boolean }> };

/**
 * The book after one more look. The time between two looks is counted by how the run stood at the first of them. A run is
 * frozen with its process group, because a stop reaches the whole group. A run seen for the first time starts from nothing. Pure.
 */
export function theRunsWorked(book: RunsBook | undefined, rows: ProcRow[], now: number): RunsBook {
  const frozenGroups = new Set(rows.filter((r) => r.frozen).map((r) => r.pgid));
  const runs: RunsBook["runs"] = {};
  for (const r of rows) {
    if (!VITEST_RE.test(r.cmd)) continue;
    const was = book?.runs[r.pid];
    // The start is computed from the clock of the boot, which can move by a second: another start is another process.
    const same = was && Math.abs(was.startMs - r.startMs) < 5_000 ? was : null;
    runs[r.pid] = {
      startMs: r.startMs,
      workedMs: same ? same.workedMs + (same.frozen ? 0 : Math.max(0, now - book!.at)) : 0,
      frozen: frozenGroups.has(r.pgid),
    };
  }
  return { at: now, runs };
}

const DEV_RE = /(^|\/)next-server\b|next(\/dist\/bin\/next)? dev\b/;
const VITEST_RE = /vitest(\.mjs)? run\b/;

/** Pure filter deciding which runaway processes should be stopped. */
export function findRunawayProcesses(rows: ProcRow[], nowMs: number, selfPid = -1, book?: RunsBook): Array<{ row: ProcRow; why: string }> {
  const out: Array<{ row: ProcRow; why: string }> = [];
  for (const r of rows) {
    if (r.pid === selfPid) continue;
    if (r.locked) continue;
    if (r.cwd.startsWith("/home/claude/actions-runner")) continue;
    const ageMin = (nowMs - r.startMs) / 60_000;
    if (DEV_RE.test(r.cmd)) {
      if (r.mb > GUARDIAN_DEFAULTS.devMaxMb) {
        out.push({ row: r, why: `dev server holds ${r.mb} MB (> ${GUARDIAN_DEFAULTS.devMaxMb} MB)` });
      } else if (ageMin > GUARDIAN_DEFAULTS.devMaxMin) {
        out.push({ row: r, why: `dev server running ${Math.round(ageMin)} min (> ${GUARDIAN_DEFAULTS.devMaxMin} min)` });
      }
    } else if (VITEST_RE.test(r.cmd)) {
      const run = book?.runs[r.pid];
      const workedMin = run ? run.workedMs / 60_000 : ageMin;
      if (!run?.frozen && workedMin > GUARDIAN_DEFAULTS.vitestMaxMin) {
        out.push({ row: r, why: `vitest run worked ${Math.round(workedMin)} min of ${Math.round(ageMin)} (> ${GUARDIAN_DEFAULTS.vitestMaxMin} min)` });
      }
    }
  }
  return out;
}

/** Scans /proc for current-UID processes (never touches root/Docker containers). */
export function scanUserProcesses(): ProcRow[] {
  const uid = process.getuid ? process.getuid() : 1000;
  let bootSec = 0;
  try {
    const m = /^btime\s+(\d+)/m.exec(readFileSync("/proc/stat", "utf8"));
    if (m) bootSec = Number(m[1]);
  } catch { return []; }
  const hz = 100; // Linux USER_HZ (standard on x86_64 & arm64)
  const rows: ProcRow[] = [];
  let entries: string[] = [];
  try { entries = readdirSync("/proc"); } catch { return []; }
  for (const p of entries) {
    if (!/^[0-9]+$/.test(p)) continue;
    try {
      const dir = `/proc/${p}`;
      if (statSync(dir).uid !== uid) continue;
      const cmd = readFileSync(`${dir}/cmdline`, "utf8").replace(/\0/g, " ").trim();
      if (!DEV_RE.test(cmd) && !VITEST_RE.test(cmd)) continue;
      const statText = readFileSync(`${dir}/stat`, "utf8");
      const tail = statText.slice(statText.lastIndexOf(")") + 2).split(/\s+/);
      const pgid = Number(tail[2] ?? 0);
      const startTicks = Number(tail[19] ?? 0);
      const status = readFileSync(`${dir}/status`, "utf8");
      let kb = 0;
      for (const m of status.matchAll(/^(?:VmRSS|VmSwap):\s+(\d+)/gm)) kb += Number(m[1]);
      const cwd = readlinkSync(`${dir}/cwd`);
      let locked = false;
      try {
        const fds = readdirSync(`${dir}/fd`).map((f) => { try { return readlinkSync(`${dir}/fd/${f}`); } catch { return ""; } });
        locked = holdsABoxLock(fds);
      } catch {}
      let frozen = false;
      try {
        const cgroup = /^0::(.+)$/m.exec(readFileSync(`${dir}/cgroup`, "utf8"))?.[1];
        frozen = /^frozen 1$/m.test(readFileSync(`/sys/fs/cgroup${cgroup}/cgroup.events`, "utf8"));
      } catch {}
      rows.push({
        pid: Number(p),
        pgid,
        startMs: (bootSec + startTicks / hz) * 1000,
        mb: Math.floor(kb / 1024),
        cmd,
        cwd,
        locked,
        frozen,
      });
    } catch {}
  }
  return rows;
}

const WATCH_LOG = join(homedir(), ".the-memory-watch.log");

/** Asynchronously stops a runaway process group (SIGTERM -> 10s -> SIGKILL) without blocking HTTP/SSE. */
export async function stopProcessGroup(r: ProcRow, why: string, dry: boolean): Promise<string> {
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const line = `${stamp} ${dry ? "WOULD STOP" : "STOPPED"} pid ${r.pid} in ${r.cwd}: ${why}: ${r.cmd.slice(0, 120)}`;
  if (dry) return line;
  let selfPgid = -1;
  try {
    const st = readFileSync("/proc/self/stat", "utf8");
    selfPgid = Number(st.slice(st.lastIndexOf(")") + 2).split(/\s+/)[2] ?? -1);
  } catch {}
  const signalTarget = (sig: NodeJS.Signals) => {
    try {
      if (r.pgid > 1 && r.pgid !== selfPgid) process.kill(-r.pgid, sig);
      else process.kill(r.pid, sig);
    } catch {}
  };
  signalTarget("SIGTERM");
  for (let i = 0; i < 10; i++) {
    await new Promise((res) => setTimeout(res, 1000));
    if (!existsSync(`/proc/${r.pid}`)) break;
  }
  if (existsSync(`/proc/${r.pid}`)) signalTarget("SIGKILL");
  try { appendFileSync(WATCH_LOG, line + "\n"); } catch {}
  return line;
}

/** Non-blocking Telegram courier send (never logs token/secrets). */
export async function sendTelegramAlert(courierPath: string | undefined, text: string): Promise<boolean> {
  const bin = courierPath || "/home/claude/bin/tg-send";
  if (!existsSync(bin)) return false;
  try {
    const p = Bun.spawn([bin, "--text", "-"], { stdin: new Response(text), stdout: "ignore", stderr: "pipe" });
    const killer = setTimeout(() => { try { p.kill(); } catch {} }, 15_000);
    const code = await p.exited;
    clearTimeout(killer);
    return code === 0;
  } catch {
    return false;
  }
}
