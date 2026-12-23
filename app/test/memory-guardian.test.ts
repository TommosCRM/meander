import { describe, expect, test } from "bun:test";
import type { HostMetricRow } from "../src/db";
import { evaluateHostAlerts, findRunawayProcesses, parseOomKillCount, theRunsWorked, type ProcRow, type RunsBook } from "../src/memory-guardian";

const host = (over: Partial<HostMetricRow> = {}): HostMetricRow => ({
  host: "hetzner",
  ts: 1_000_000,
  ok: true,
  error: null,
  cores: 8,
  cpu_pct: 30,
  cpu_avg3_pct: 30,
  load1: 3.0,
  load5: 3.0,
  psi_cpu_some: 2,
  psi_mem_some: 0.09,
  ram_total_mb: 64_000,
  ram_avail_mb: 33_800,
  swap_total_mb: 16_367,
  swap_used_mb: 16_349,
  disk_free_gb: 120,
  gates_running: false,
  slots_total: 4,
  slots_busy: 0,
  verdict: "ok",
  pressure: "ok",
  hogs: [{ pid: 4887, comm: "jmx-mcp", rss_mb: 4333, swap_mb: 1244, cmd: "python3 -m jmx_mcp_service.main" }],
  ...over,
});

describe("Memory Guardian — Smart Host Alerts", () => {
  test("stays SILENT when swap is 99.9% full but RAM is plentiful (33.8 GiB) and PSI mem is 0.09", () => {
    const r = evaluateHostAlerts({ metric: host(), prev: undefined, oomKillTotal: 10, now: 1_000_000 });
    expect(r.alerts).toHaveLength(0);
    expect(r.next.level).toBe("ok");
    expect(r.next.lastOomCount).toBe(10);
  });

  test("emits WARN (no Telegram) when swap >= 90% AND RAM < 16 GiB, respecting 12h cooldown", () => {
    const now = 1_000_000;
    const tight = host({ ram_avail_mb: 14_000 });
    const r1 = evaluateHostAlerts({ metric: tight, prev: undefined, oomKillTotal: 10, now });
    expect(r1.alerts).toHaveLength(1);
    expect(r1.alerts[0]!.severity).toBe("warn");
    expect(r1.alerts[0]!.sendTelegram).toBe(false);

    // Within 12h cooldown -> suppressed
    const r2 = evaluateHostAlerts({ metric: tight, prev: r1.next, oomKillTotal: 10, now: now + 3_600_000 });
    expect(r2.alerts).toHaveLength(0);

    // Hysteresis: RAM rises to 17 GiB (< 18 GiB exit) -> stays warn without spamming
    const r3 = evaluateHostAlerts({ metric: host({ ram_avail_mb: 17_000 }), prev: r2.next, oomKillTotal: 10, now: now + 4_000_000 });
    expect(r3.next.level).toBe("warn");
    expect(r3.alerts).toHaveLength(0);

    // Clears once RAM >= 18 GiB
    const r4 = evaluateHostAlerts({ metric: host({ ram_avail_mb: 20_000 }), prev: r3.next, oomKillTotal: 10, now: now + 5_000_000 });
    expect(r4.next.level).toBe("ok");
  });

  test("emits CRITICAL + Telegram on RAM < 8 GiB, PSI >= 10, or OOM delta > 0, then RECOVERED", () => {
    const now = 10_000_000;
    const s0 = evaluateHostAlerts({ metric: host(), prev: undefined, oomKillTotal: 5, now }).next;

    // PSI memory thrashing
    const r1 = evaluateHostAlerts({ metric: host({ psi_mem_some: 12.5 }), prev: s0, oomKillTotal: 5, now: now + 60_000 });
    expect(r1.alerts).toHaveLength(1);
    expect(r1.alerts[0]!.severity).toBe("critical");
    expect(r1.alerts[0]!.sendTelegram).toBe(true);
    expect(r1.alerts[0]!.body).toContain("jmx-mcp");

    // Suppressed during 1h cooldown if no new OOM
    const r2 = evaluateHostAlerts({ metric: host({ psi_mem_some: 12.5 }), prev: r1.next, oomKillTotal: 5, now: now + 300_000 });
    expect(r2.alerts).toHaveLength(0);

    // New OOM-kill bypasses cooldown immediately!
    const r3 = evaluateHostAlerts({ metric: host({ psi_mem_some: 12.5 }), prev: r2.next, oomKillTotal: 6, now: now + 400_000 });
    expect(r3.alerts).toHaveLength(1);
    expect(r3.alerts[0]!.body).toContain("OOM-kill (+1)");

    // Recovers cleanly with RECOVERED Telegram notice
    const r4 = evaluateHostAlerts({ metric: host({ psi_mem_some: 1.0, ram_avail_mb: 24_000 }), prev: r3.next, oomKillTotal: 6, now: now + 500_000 });
    expect(r4.next.level).toBe("ok");
    expect(r4.alerts).toHaveLength(1);
    expect(r4.alerts[0]!.severity).toBe("recovered");
    expect(r4.alerts[0]!.sendTelegram).toBe(true);
  });

  test("alerts on low disk (< 10 GiB) and recovers at >= 15 GiB", () => {
    const now = 5_000_000;
    const r1 = evaluateHostAlerts({ metric: host({ disk_free_gb: 8.2 }), prev: undefined, oomKillTotal: null, now });
    expect(r1.alerts).toHaveLength(1);
    expect(r1.alerts[0]!.kind).toBe("disk_low");
    expect(r1.alerts[0]!.sendTelegram).toBe(true);

    const r2 = evaluateHostAlerts({ metric: host({ disk_free_gb: 12.0 }), prev: r1.next, oomKillTotal: null, now: now + 60_000 });
    expect(r2.next.diskLow).toBe(true);
    expect(r2.alerts).toHaveLength(0);

    const r3 = evaluateHostAlerts({ metric: host({ disk_free_gb: 18.0 }), prev: r2.next, oomKillTotal: null, now: now + 120_000 });
    expect(r3.next.diskLow).toBe(false);
    expect(r3.alerts[0]!.kind).toBe("disk_recovered");
  });

  test("parses /proc/vmstat oom_kill counter", () => {
    expect(parseOomKillCount("pgpgin 123\noom_kill 7\npgsteal 4\n")).toBe(7);
    expect(parseOomKillCount("pgpgin 123\n")).toBeNull();
  });
});

describe("Memory Guardian — Runaway Process Watchdog", () => {
  test("stops oversized/stale next dev and stale vitest, protects runners, locks, and self", () => {
    const now = 10_000_000;
    const proc = (over: Partial<ProcRow>): ProcRow => ({
      pid: 100, pgid: 100, startMs: now - 10 * 60_000, mb: 500, cmd: "", cwd: "/home/claude/projects/wt-a", locked: false, ...over,
    });
    const rows = [
      proc({ pid: 1, cmd: "next-server (v15)", mb: 7000 }),                                       // KILL (> 6144 MB)
      proc({ pid: 2, cmd: "node next/dist/bin/next dev", startMs: now - 75 * 60_000 }),           // KILL (> 60 min)
      proc({ pid: 3, cmd: "node vitest.mjs run foo.test.ts", startMs: now - 50 * 60_000 }),       // KILL (> 45 min)
      proc({ pid: 4, cmd: "next-server (v15)", mb: 8000, locked: true }),                         // SAFE (box lock)
      proc({ pid: 5, cmd: "next-server (v15)", mb: 8000, cwd: "/home/claude/actions-runner/w" }), // SAFE (runner)
      proc({ pid: 6, cmd: "node vitest.mjs run bar.test.ts", startMs: now - 10 * 60_000 }),       // SAFE (10 min)
      proc({ pid: 7, cmd: "next-server (v15)", mb: 7000 }),                                       // SAFE (selfPid)
    ];
    const hits = findRunawayProcesses(rows, now, 7);
    expect(hits.map((h) => h.row.pid)).toEqual([1, 2, 3]);
  });

  test("the 45 minutes of a vitest run count no minute in which Meander had frozen it", () => {
    const MIN = 60_000;
    const run = (over: Partial<ProcRow>): ProcRow => ({
      pid: 10, pgid: 10, startMs: 0, mb: 500, cmd: "node vitest.mjs run a.test.ts", cwd: "/home/claude/projects/wt-a", locked: false, frozen: false, ...over,
    });
    let book: RunsBook | undefined;
    const stoppedAt = (min: number, rows: ProcRow[]) => {
      book = JSON.parse(JSON.stringify(theRunsWorked(book, rows, min * MIN))) as RunsBook; // as the service keeps it over a restart
      return findRunawayProcesses(rows, min * MIN, -1, book).map((h) => `${h.row.pid}: ${h.why}`);
    };
    // 23 Dec: frozen at the 1st minute, stopped at the 46th. Pid 11 is the shell of the same group: a stop of it stops the run.
    const both = (frozen: boolean) => [run({ frozen }), run({ pid: 11, cmd: "bash -c vitest run a.test.ts" })];
    expect(stoppedAt(0, both(false))).toEqual([]);
    expect(stoppedAt(1, both(true))).toEqual([]);
    expect(stoppedAt(46, both(true))).toEqual([]);
    expect(stoppedAt(200, both(true))).toEqual([]);  // frozen: never stopped for time
    expect(stoppedAt(201, both(false))).toEqual([]); // thawed: it worked 1 minute
    expect(stoppedAt(245, both(false))).toEqual([]); // 45 minutes of work
    expect(stoppedAt(246, both(false))).toEqual([10, 11].map((pid) => `${pid}: vitest run worked 46 min of 246 (> 45 min)`));
    // Another process that got the same pid starts from nothing.
    expect(stoppedAt(247, [run({ startMs: 247 * MIN })])).toEqual([]);
  });
});
