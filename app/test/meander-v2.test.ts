import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeanderDB, type HostMetricRow, type SlotRow } from "../src/db";
import { admitSlot, classifyPressure, decideGovernor, nextTurnFree, parseMeminfo, parsePsiAvg60 } from "../src/governor";
import { theApp } from "../src/server";

const baseHost = (over: Partial<HostMetricRow> = {}): HostMetricRow => ({
  host: "hetzner",
  ts: 1_000_000,
  ok: true,
  error: null,
  cores: 8,
  cpu_pct: 30,
  cpu_avg3_pct: 31,
  load1: 3.4,
  load5: 3.2,
  psi_cpu_some: 4,
  psi_mem_some: 1,
  ram_total_mb: 64_000,
  ram_avail_mb: 32_000,
  swap_total_mb: 16_000,
  swap_used_mb: 15_000,
  disk_free_gb: 120,
  gates_running: false,
  slots_total: 4,
  slots_busy: 0,
  verdict: "ok",
  pressure: "ok",
  hogs: [],
  ...over,
});

describe("MeanderDB (SQLite WAL)", () => {
  test("preserves exact ordering of all 5 approval lists", () => {
    const db = new MeanderDB(":memory:");
    db.setWords({ approved: ["c", "a", "b"], paused: ["x", "y"], started: ["a"], checked: ["z"], declined: ["d"] }, 100);
    expect(db.getWords()).toEqual({ approved: ["c", "a", "b"], paused: ["x", "y"], started: ["a"], checked: ["z"], declined: ["d"] });
    db.close();
  });

  test("replaces tasks cleanly and hides offScreen", () => {
    const db = new MeanderDB(":memory:");
    const raw = [
      { id: "t1", title: "One", status: "running" },
      { id: "t2", title: "Hidden", status: "new", offScreen: true },
    ];
    const parsed = raw.map((r) => ({ id: r.id, title: r.title, status: r.status as "running" | "new", note: "", source: "", explain: "", check: "", asks: [], steps: [], prs: [], left: [] }));
    db.replaceTasksFromJson(raw, parsed, 1000);
    expect(db.listTasks().map((t) => t.id)).toEqual(["t1"]);
    // Removed task disappears
    db.replaceTasksFromJson([], [], 2000);
    expect(db.listTasks()).toEqual([]);
    db.close();
  });

  test("manages leases lifecycle: claim, beat, expire, release", () => {
    const db = new MeanderDB(":memory:");
    const c1 = db.claimOrBeatLease({ task_id: "one-stripe", worker_id: "b1", host: "hetzner", kind: "builder", ttl_s: 30, now: 1000 });
    expect(c1.created).toBe(true);
    expect(db.listActiveLeases(1000)).toHaveLength(1);

    const b1 = db.claimOrBeatLease({ task_id: "one-stripe", worker_id: "b1", host: "hetzner", kind: "builder", ttl_s: 60, now: 20_000 });
    expect(b1.created).toBe(false);
    expect(b1.lease.expires_at).toBe(80_000);

    // Still active at 70s, expired at 81s
    expect(db.reapExpiredLeases(70_000)).toHaveLength(0);
    expect(db.reapExpiredLeases(81_000)).toHaveLength(1);
    expect(db.listActiveLeases(81_000)).toHaveLength(0);

    // Re-claim and explicitly release
    const c2 = db.claimOrBeatLease({ task_id: "one-stripe", worker_id: "b1", host: "hetzner", kind: "builder", ttl_s: 60, now: 90_000 });
    expect(c2.created).toBe(true);
    expect(db.releaseLease(c2.lease.lease_id, 91_000)?.state).toBe("released");
    expect(db.listActiveLeases(91_000)).toHaveLength(0);
    db.close();
  });

  test("auto-flips fresh facts to stale after TTL and keeps unread intact", () => {
    const db = new MeanderDB(":memory:");
    db.setFact({ key: "host.hetzner", value: { ok: true }, source: "/proc", observed_at: 10_000, ttl_ms: 15_000, status: "fresh" });
    db.setFact({ key: "host.oracle", value: null, source: "ssh", observed_at: null, ttl_ms: 45_000, status: "unread", error: "timeout" });

    expect(db.listFacts(20_000).find((f) => f.key === "host.hetzner")?.status).toBe("fresh");
    expect(db.listFacts(30_000).find((f) => f.key === "host.hetzner")?.status).toBe("stale");
    const o = db.listFacts(30_000).find((f) => f.key === "host.oracle");
    expect(o?.status).toBe("unread");
    expect(o?.error).toBe("timeout");
    db.close();
  });
});

describe("Anti-thrash Governor & Slot Admission", () => {
  test("parsers extract meminfo and PSI avg60 accurately", () => {
    const mem = parseMeminfo("MemTotal: 65536000 kB\nMemAvailable: 32768000 kB\nSwapTotal: 16384000 kB\nSwapFree: 1024000 kB\n");
    expect(mem.ramTotalMb).toBe(64_000);
    expect(mem.ramAvailMb).toBe(32_000);
    expect(mem.swapUsedMb).toBe(15_000);
    expect(parsePsiAvg60("some avg10=12.34 avg60=8.91 avg300=4.56 total=12345\n")).toBe(8.91);
  });

  test("the turn widens under 55% busy3 and narrows only at 75%: no flip-flop between them, and no load in it", () => {
    expect(nextTurnFree(56, false)).toBe(false);
    expect(nextTurnFree(54, false)).toBe(true);
    expect(nextTurnFree(56, true)).toBe(true);
    expect(nextTurnFree(74, true)).toBe(true);
    expect(nextTurnFree(75, true)).toBe(false);
  });

  test("classifyPressure uses hysteresis for CPU and RAM", () => {
    const highCpu = { ok: true, cores: 8, cpu_avg3_pct: 82, load1: 5.5, psi_cpu_some: 10, psi_mem_some: 1, ram_avail_mb: 24_000, swap_total_mb: 16_000, swap_used_mb: 2_000 };
    expect(classifyPressure(highCpu, "ok")).toBe("cpu");
    // Drops to 65% — stays in cpu pressure until < 55%
    expect(classifyPressure({ ...highCpu, cpu_avg3_pct: 65, load1: 4.5 }, "cpu")).toBe("cpu");
    expect(classifyPressure({ ...highCpu, cpu_avg3_pct: 48, load1: 3.2 }, "cpu")).toBe("ok");
  });

  // 23 Dec 2026, 00:16 and 00:23 London: the hook refused front's reader at busy3 49% with 40 GiB free, for the load alone.
  test("the load decides nothing: only busy3 and PSI make CPU pressure (Yura, 19 Dec)", () => {
    const at = (over: Partial<HostMetricRow>, prev: "ok" | "cpu" = "ok") => classifyPressure(baseHost({ ram_avail_mb: 40_000, psi_cpu_some: 8, ...over }), prev);
    expect(at({ load1: 7.6, cpu_avg3_pct: 49 })).toBe("ok");
    expect(at({ load1: 2, cpu_avg3_pct: 82 })).toBe("cpu");
    expect(at({ load1: 2, cpu_avg3_pct: 49, psi_cpu_some: 31 })).toBe("cpu");
    expect(at({ load1: 6, cpu_avg3_pct: 50 }, "cpu")).toBe("ok");
    // The way out stays under 55% and under PSI 15.
    expect(at({ load1: 2, cpu_avg3_pct: 60 }, "cpu")).toBe("cpu");
    expect(at({ load1: 2, cpu_avg3_pct: 50, psi_cpu_some: 16 }, "cpu")).toBe("cpu");
  });

  test("a frozen task is thawed at busy3 49%, whatever the load", () => {
    expect(decideGovernor({
      now: 1_000_000, busy1: 45, busy3: 49, load1: 7.6, cores: 8, ramAvailMb: 40_000, psiMemSome: 0, pressure: "ok",
      running: [{ task_id: "low", title: "Low", orderIndex: 3, inTurn: false, locked: false, cpuPct: 0, pids: [3] }],
      stopped: [{ task: "low", title: "Low", since: "00:10", pids: [3], why: "cpu" }],
      lastGlobalActionAt: 0, lastTaskActionAt: {},
    }).action).toBe("unfreeze");
  });

  test("NEVER freezes out-of-turn task at 31% CPU (fixes 2026-12-18 23:02 thrashing bug)", () => {
    const decision = decideGovernor({
      now: 1_000_000,
      busy1: 25,
      busy3: 31,
      load1: 3.47,
      cores: 8,
      ramAvailMb: 34_000,
      psiMemSome: 0.5,
      pressure: "ok",
      running: [
        { task_id: "one-stripe", title: "One Stripe", orderIndex: 3, inTurn: false, locked: false, cpuPct: 120, pids: [1234] },
      ],
      stopped: [],
      lastGlobalActionAt: 0,
      lastTaskActionAt: {},
    });
    expect(decision.action).toBe("none");
  });

  test("freezes out-of-turn task only when busy3 >= 75%, respects task #1, locks, and 5m cooldown", () => {
    const base = {
      now: 1_000_000,
      busy1: 82,
      busy3: 78,
      load1: 6.5,
      cores: 8,
      ramAvailMb: 28_000,
      psiMemSome: 1,
      pressure: "ok" as const,
      stopped: [],
      lastGlobalActionAt: 0,
      lastTaskActionAt: {},
    };
    // Task #1 (orderIndex 0) and locked tasks are never frozen
    expect(decideGovernor({
      ...base,
      running: [
        { task_id: "top", title: "Top", orderIndex: 0, inTurn: false, locked: false, cpuPct: 200, pids: [1] },
        { task_id: "locked", title: "Locked", orderIndex: 2, inTurn: false, locked: true, cpuPct: 200, pids: [2] },
      ],
    }).action).toBe("none");

    // Out-of-turn unlocked task >= 50% CPU IS frozen at busy3=78%
    const fr = decideGovernor({
      ...base,
      running: [
        { task_id: "top", title: "Top", orderIndex: 0, inTurn: true, locked: false, cpuPct: 150, pids: [1] },
        { task_id: "low", title: "Low", orderIndex: 3, inTurn: false, locked: false, cpuPct: 110, pids: [3] },
      ],
    });
    expect(fr.action).toBe("freeze");
    if (fr.action === "freeze") {
      expect(fr.task_id).toBe("low");
      expect(fr.why).toBe("order");
    }

    // Cooldown blocks thrashing within 5 minutes
    expect(decideGovernor({
      ...base,
      lastTaskActionAt: { low: 1_000_000 - 120_000 },
      running: [{ task_id: "low", title: "Low", orderIndex: 3, inTurn: false, locked: false, cpuPct: 110, pids: [3] }],
    }).action).toBe("none");
  });

  test("unfreezes stopped task immediately once cores are comfortable (< 55%) and cooldown elapsed", () => {
    const decision = decideGovernor({
      now: 1_000_000,
      busy1: 30,
      busy3: 35,
      load1: 3.1,
      cores: 8,
      ramAvailMb: 30_000,
      psiMemSome: 0,
      pressure: "ok",
      running: [{ task_id: "low", title: "Low", orderIndex: 3, inTurn: false, locked: false, cpuPct: 0, pids: [3] }],
      stopped: [{ task: "low", title: "Low", since: "23:00", pids: [3], why: "order" }],
      lastGlobalActionAt: 1_000_000 - 120_000,
      lastTaskActionAt: { low: 1_000_000 - 6 * 60_000 },
    });
    expect(decision.action).toBe("unfreeze");
  });

  test("admitSlot routes vitest to Oracle by free cores and RAM (even beside gates), caps concurrent builders with gates, and enforces Hetzner RAM floor", () => {
    const now = 1_000_000;
    const hetzner = baseHost({ ts: now, ram_avail_mb: 24_000 });
    const oracle = baseHost({ host: "oracle", ts: now, cores: 4, load1: 1.2, ram_avail_mb: 16_000, gates_running: false, slots_total: 3 });

    expect(admitSlot({ requestedHost: "auto", kind: "vitest", hetzner, oracle, hetznerSlots: [], oracleSlots: [], now }).host).toBe("oracle");

    // Oracle gates running WITH free cores and RAM -> admits 1 yielding builder slot; refuses 2nd concurrent slot
    const oGatesFree = { ...oracle, gates_running: true, load1: 2.1 };
    const s1: SlotRow = { slot_id: "s1", host: "oracle", kind: "vitest", task_id: "a", worker_id: "w1", pid: null, acquired_at: now, heartbeat_at: now, expires_at: now + 60_000 };
    expect(admitSlot({ requestedHost: "oracle", kind: "vitest", hetzner, oracle: oGatesFree, hetznerSlots: [], oracleSlots: [], now })).toEqual({
      allowed: true,
      host: "oracle",
      reason: "Oracle free beside gates (yields)",
    });
    expect(admitSlot({ requestedHost: "auto", kind: "vitest", hetzner, oracle: oGatesFree, hetznerSlots: [], oracleSlots: [], now }).host).toBe("oracle");
    expect(admitSlot({ requestedHost: "oracle", kind: "vitest", hetzner, oracle: oGatesFree, hetznerSlots: [], oracleSlots: [s1], now }).allowed).toBe(false);

    // Oracle saturated by load, low RAM, or high CPU PSI -> refuses explicit oracle and auto falls back to Hetzner
    const oBusy = { ...oracle, gates_running: true, load1: 3.4 };
    expect(admitSlot({ requestedHost: "oracle", kind: "vitest", hetzner, oracle: oBusy, hetznerSlots: [], oracleSlots: [], now }).allowed).toBe(false);
    expect(admitSlot({ requestedHost: "auto", kind: "vitest", hetzner, oracle: oBusy, hetznerSlots: [], oracleSlots: [], now }).host).toBe("hetzner");
    const oLowRam = { ...oracle, ram_avail_mb: 3_000 };
    expect(admitSlot({ requestedHost: "oracle", kind: "vitest", hetzner, oracle: oLowRam, hetznerSlots: [], oracleSlots: [], now }).allowed).toBe(false);
    const oHighPsi = { ...oracle, psi_cpu_some: 35 };
    expect(admitSlot({ requestedHost: "oracle", kind: "vitest", hetzner, oracle: oHighPsi, hetznerSlots: [], oracleSlots: [], now }).allowed).toBe(false);

    // Oracle idle supports 3 concurrent typecheck slots (3 worker dirs), max 2 vitest slots, and 3 total
    const s2: SlotRow = { ...s1, slot_id: "s2", worker_id: "w2" };
    const t1: SlotRow = { ...s1, slot_id: "t1", kind: "typecheck", worker_id: "w3" };
    const t2: SlotRow = { ...t1, slot_id: "t2", worker_id: "w4" };
    const t3: SlotRow = { ...t1, slot_id: "t3", worker_id: "w5" };
    expect(admitSlot({ requestedHost: "oracle", kind: "typecheck", hetzner, oracle, hetznerSlots: [], oracleSlots: [s1, s2], now }).allowed).toBe(true);
    expect(admitSlot({ requestedHost: "oracle", kind: "vitest", hetzner, oracle, hetznerSlots: [], oracleSlots: [s1, s2], now }).allowed).toBe(false);
    expect(admitSlot({ requestedHost: "oracle", kind: "typecheck", hetzner, oracle, hetznerSlots: [], oracleSlots: [t1, t2], now }).allowed).toBe(true);
    expect(admitSlot({ requestedHost: "oracle", kind: "typecheck", hetzner, oracle, hetznerSlots: [], oracleSlots: [t1, t2, t3], now }).allowed).toBe(false);

    // Hetzner refuses new build below 8 GiB free RAM
    const lowRam = baseHost({ ts: now, ram_avail_mb: 6_000 });
    expect(admitSlot({ requestedHost: "hetzner", kind: "build", hetzner: lowRam, oracle, hetznerSlots: [], oracleSlots: [], now }).allowed).toBe(false);
  });
});

describe("Meander v2 Server API & Auth", () => {
  const ORIGIN = "https://meander.example";
  const TOKEN = "test-agent-token-0123456789abcdef";

  function makeApp() {
    const plan = mkdtempSync(join(tmpdir(), "m2-plan-"));
    const pages = mkdtempSync(join(tmpdir(), "m2-pages-"));
    const state = mkdtempSync(join(tmpdir(), "m2-state-"));
    for (const f of ["app.html", "signin.html"]) writeFileSync(join(pages, f), f);
    writeFileSync(join(plan, "tasks.json"), JSON.stringify([{ id: "t1", title: "Task One", status: "running", steps: [] }]));
    writeFileSync(join(plan, "yuri.json"), JSON.stringify({ approved: ["t1"], paused: [], started: [], checked: [], declined: [] }));
    const app = theApp({
      planDir: plan,
      approvalsFile: "yuri.json",
      who: { owner: "Yuri", lead: "lead" },
      stateDir: state,
      dbPath: ":memory:",
      rpID: "meander.example",
      origin: ORIGIN,
      pages: { dir: pages, publicFiles: new Set() },
      agentToken: TOKEN,
      send: null,
    });
    app.readThePlan();
    return { app, plan };
  }

  test("/api/health is public minimal; machine API requires Bearer token", async () => {
    const { app } = makeApp();
    const h = await app.fetch(new Request(ORIGIN + "/api/health"));
    expect(h.status).toBe(200);
    const hj = await h.json() as Record<string, unknown>;
    expect(hj.ok).toBe(true);
    expect(hj.version).toBe("2.0.0");
    expect(JSON.stringify(hj)).not.toContain("Task One");

    // Unauthenticated mutating calls -> 401
    expect((await app.fetch(new Request(ORIGIN + "/api/leases", { method: "POST", body: "{}" }))).status).toBe(401);
    expect((await app.fetch(new Request(ORIGIN + "/api/slots/acquire", { method: "POST", body: "{}" }))).status).toBe(401);
    expect((await app.fetch(new Request(ORIGIN + "/api/events/emit", { method: "POST", body: "{}" }))).status).toBe(401);
    expect((await app.fetch(new Request(ORIGIN + "/api/metrics"))).status).toBe(401);

    // Authenticated lease claim -> appears in /api/leases -> release
    const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const claimRes = await app.fetch(new Request(ORIGIN + "/api/leases", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ task_id: "t1", worker_id: "b1", host: "hetzner", kind: "builder", ttl_s: 60 }),
    }));
    expect(claimRes.status).toBe(200);
    const { lease } = await claimRes.json() as { lease: { lease_id: string } };
    const listRes = await app.fetch(new Request(ORIGIN + "/api/leases", { headers: auth }));
    expect(((await listRes.json()) as { leases: unknown[] }).leases).toHaveLength(1);

    const delRes = await app.fetch(new Request(ORIGIN + `/api/leases/${encodeURIComponent(lease.lease_id)}`, { method: "DELETE", headers: auth }));
    expect(delRes.status).toBe(200);
    app.db.close();
  });

  test("press writes legacy yuri.json atomically and records SQLite event", async () => {
    const { app, plan } = makeApp();
    const res = await app.fetch(new Request(ORIGIN + "/api/press", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ kind: "pause", id: "t1" }),
    }));
    expect(res.status).toBe(200);
    const yuriJson = JSON.parse(readFileSync(join(plan, "yuri.json"), "utf8"));
    expect(yuriJson.paused).toContain("t1");
    expect(app.db.getWords().paused).toContain("t1");
    expect(app.db.listEvents(5).some((e) => e.kind === "press" && e.task_id === "t1")).toBe(true);
    app.db.close();
  });

  test("/api/events streams emitted SSE events live", async () => {
    const { app } = makeApp();
    const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const sse = await app.fetch(new Request(ORIGIN + "/api/events", { headers: auth }));
    expect(sse.status).toBe(200);
    const reader = sse.body!.getReader();
    const dec = new TextDecoder();
    const first = dec.decode((await reader.read()).value);
    expect(first).toContain(": connected");

    await app.fetch(new Request(ORIGIN + "/api/events/emit", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ kind: "note", task_id: "t1", summary: "hello sse" }),
    }));
    const second = dec.decode((await reader.read()).value);
    expect(second).toContain("event: note");
    expect(second).toContain("hello sse");
    await reader.cancel();
    app.db.close();
  });
});
