/**
 * Meander v2 — single authoritative SQLite store (WAL mode, bun:sqlite).
 *
 * Replaces 15 scattered JSON files rewritten by multiple processes with one
 * transactional writer inside the Meander daemon:
 *   - tasks & approvals (imported from and safely synced with tasks.json / yuri.json)
 *   - leases (push-based live worker heartbeats with TTL expiry)
 *   - slots (admission control semaphores for Hetzner & Oracle heavy jobs)
 *   - events (append-only real-time audit trail for SSE & CLI)
 *   - host_metrics (multi-host CPU, PSI, RAM, Swap, disk, slots telemetry)
 *   - facts (honesty layer: every external fact carries source, observed_at, ttl_ms, status, error)
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { planLabelsMatch, planOf, type Step, type Task, type TaskPlan, type Words } from "./plan";
import { gatesCycleKey, isApprovedByOwner, type GatesPrRaw, type GatesPrRow } from "./gates-prs";

export type PlanViolation = { task_id: string; error: string };

export class PlanChangedError extends Error {
  readonly code = "PLAN_CHANGED";
  readonly violations: PlanViolation[];
  constructor(violations: PlanViolation[]) {
    super(violations.length === 1 ? violations[0]!.error : `PLAN CHANGED (${violations.length} tasks): ${violations.map((v) => `${v.task_id}: ${v.error}`).join("; ")}`);
    this.name = "PlanChangedError";
    this.violations = violations;
  }
}

export type LeaseKind = "builder" | "build" | "typecheck" | "vitest" | "review" | "deploy" | "merge" | "peer";
export type SlotKind = "build" | "typecheck" | "vitest" | "review" | "gates";
export type FactStatus = "fresh" | "stale" | "unread";

export type LeaseRow = {
  lease_id: string;
  task_id: string;
  worker_id: string;
  host: string;
  kind: LeaseKind;
  pid: number | null;
  cwd: string | null;
  label: string | null;
  started_at: number;
  heartbeat_at: number;
  expires_at: number;
  state: "active" | "expired" | "released";
};

export type SlotRow = {
  slot_id: string;
  host: string;
  kind: SlotKind;
  task_id: string | null;
  worker_id: string | null;
  pid: number | null;
  acquired_at: number;
  heartbeat_at: number;
  expires_at: number;
};

export type EventRow = {
  id: number;
  ts: number;
  kind: string;
  task_id: string | null;
  host: string | null;
  actor: string | null;
  summary: string;
  data: Record<string, unknown> | null;
};

export type MemHog = {
  pid: number;
  comm: string;
  rss_mb: number;
  swap_mb: number;
  cmd: string;
};

export type HostMetricRow = {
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

export type FactRow = {
  key: string;
  value: unknown;
  source: string;
  observed_at: number | null;
  ttl_ms: number;
  status: FactStatus;
  error: string | null;
};

export const LEASE_KINDS: readonly LeaseKind[] = ["builder", "build", "typecheck", "vitest", "review", "deploy", "merge", "peer"];
export const SLOT_KINDS: readonly SlotKind[] = ["build", "typecheck", "vitest", "review", "gates"];

const safeParse = <T>(s: string | null | undefined, fallback: T): T => {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};

export class MeanderDB {
  readonly db: Database;

  constructor(filePath: string) {
    if (filePath !== ":memory:") mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    this.db = new Database(filePath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = OFF;");
    this.migrate();
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        explain TEXT NOT NULL DEFAULT '',
        check_text TEXT NOT NULL DEFAULT '',
        asks_json TEXT NOT NULL DEFAULT '[]',
        steps_json TEXT NOT NULL DEFAULT '[]',
        prs_json TEXT NOT NULL DEFAULT '[]',
        left_json TEXT NOT NULL DEFAULT '[]',
        plan_json TEXT,
        off_screen INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT NOT NULL DEFAULT '{}',
        ord INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        task_id TEXT PRIMARY KEY,
        approved_ord INTEGER,
        paused_ord INTEGER,
        started_ord INTEGER,
        checked_ord INTEGER,
        declined_ord INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS leases (
        lease_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        host TEXT NOT NULL,
        kind TEXT NOT NULL,
        pid INTEGER,
        cwd TEXT,
        label TEXT,
        started_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        state TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_leases_state ON leases(state, expires_at);
      CREATE INDEX IF NOT EXISTS idx_leases_task ON leases(task_id, state);

      CREATE TABLE IF NOT EXISTS slots (
        slot_id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        kind TEXT NOT NULL,
        task_id TEXT,
        worker_id TEXT,
        pid INTEGER,
        acquired_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_slots_host ON slots(host, kind, expires_at);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        task_id TEXT,
        host TEXT,
        actor TEXT,
        summary TEXT NOT NULL,
        data_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC);

      CREATE TABLE IF NOT EXISTS host_metrics (
        host TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        ok INTEGER NOT NULL,
        error TEXT,
        cores INTEGER NOT NULL,
        cpu_pct REAL NOT NULL,
        cpu_avg3_pct REAL NOT NULL,
        load1 REAL NOT NULL,
        load5 REAL NOT NULL,
        psi_cpu_some REAL,
        psi_mem_some REAL,
        ram_total_mb INTEGER NOT NULL,
        ram_avail_mb INTEGER NOT NULL,
        swap_total_mb INTEGER NOT NULL,
        swap_used_mb INTEGER NOT NULL,
        disk_free_gb REAL,
        gates_running INTEGER NOT NULL DEFAULT 0,
        slots_total INTEGER NOT NULL DEFAULT 0,
        slots_busy INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL DEFAULT '',
        pressure TEXT NOT NULL DEFAULT 'ok',
        hogs_json TEXT NOT NULL DEFAULT '[]'
      );

      CREATE TABLE IF NOT EXISTS facts (
        key TEXT PRIMARY KEY,
        value_json TEXT,
        source TEXT NOT NULL,
        observed_at INTEGER,
        ttl_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gates_prs (
        pr_number INTEGER PRIMARY KEY,
        repo TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT '',
        head_sha TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        is_draft INTEGER NOT NULL DEFAULT 0,
        approved_by_owner INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'open',
        pushed_cycle_key TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_gates_prs_state ON gates_prs(state, pr_number);
    `);
    // Additive migration for existing meander.sqlite databases created before immutable task plans / first_seen_at.
    const taskCols = this.db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    if (!taskCols.some((c) => c.name === "plan_json")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN plan_json TEXT;");
    }
    if (!taskCols.some((c) => c.name === "first_seen_at")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN first_seen_at INTEGER;");
    }
  }

  close() {
    this.db.close();
  }

  // ---- Meta ----
  getMeta(key: string): string | null {
    const r = this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
    return r?.value ?? null;
  }
  setMeta(key: string, value: string) {
    this.db.query("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---- Tasks ----
  replaceTasksFromJson(rawTasks: unknown[], parsedTasks: Task[], now: number): { changed: number; total: number; rejected: PlanViolation[] } {
    const rawById = new Map<string, Record<string, unknown>>();
    for (const item of rawTasks) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.id === "string" && rec.id) rawById.set(rec.id, rec);
      }
    }
    const rejected: PlanViolation[] = [];
    const tx = this.db.transaction(() => {
      const keep = new Set<string>();
      const existingRows = this.db.query("SELECT id, plan_json FROM tasks").all() as Array<{ id: string; plan_json: string | null }>;
      const existingPlanById = new Map<string, TaskPlan | undefined>();
      for (const row of existingRows) {
        const parsed = safeParse<unknown>(row.plan_json, null);
        existingPlanById.set(row.id, planOf(parsed));
      }
      const upsert = this.db.query(`
        INSERT INTO tasks (id, title, status, note, source, explain, check_text, asks_json, steps_json, prs_json, left_json, plan_json, off_screen, raw_json, ord, updated_at, first_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title, status = excluded.status, note = excluded.note, source = excluded.source,
          explain = excluded.explain, check_text = excluded.check_text, asks_json = excluded.asks_json,
          steps_json = excluded.steps_json, prs_json = excluded.prs_json, left_json = excluded.left_json,
          plan_json = excluded.plan_json, off_screen = excluded.off_screen, raw_json = excluded.raw_json,
          ord = excluded.ord, updated_at = excluded.updated_at,
          first_seen_at = COALESCE(tasks.first_seen_at, excluded.first_seen_at)
      `);
      let ord = 0;
      let changed = 0;
      for (const t of parsedTasks) {
        if (!t.id) continue;
        keep.add(t.id);
        const storedPlan = existingPlanById.get(t.id);
        const incomingPlan = t.plan;
        // Once a task has a recorded plan { at, labels }, its plan and step labels are immutable.
        if (storedPlan) {
          if (
            !incomingPlan ||
            incomingPlan.at !== storedPlan.at ||
            incomingPlan.labels.length !== storedPlan.labels.length ||
            incomingPlan.labels.some((l, i) => l !== storedPlan.labels[i])
          ) {
            rejected.push({ task_id: t.id, error: `PLAN CHANGED: task «${t.id}» plan (at ${storedPlan.at}) cannot be removed or modified` });
            ord++;
            continue;
          }
          const check = planLabelsMatch(storedPlan, t.steps);
          if (!check.ok) {
            rejected.push({ task_id: t.id, error: `${t.id}: ${check.error}` });
            ord++;
            continue;
          }
        } else if (incomingPlan) {
          const check = planLabelsMatch(incomingPlan, t.steps);
          if (!check.ok) {
            rejected.push({ task_id: t.id, error: `${t.id}: ${check.error}` });
            ord++;
            continue;
          }
        }
        const raw = rawById.get(t.id) ?? {};
        const effectivePlan = storedPlan ?? incomingPlan;
        const rawOut = effectivePlan ? { ...raw, plan: effectivePlan } : raw;
        upsert.run(
          t.id, t.title, t.status, t.note, t.source, t.explain, t.check,
          JSON.stringify(t.asks), JSON.stringify(t.steps), JSON.stringify(t.prs), JSON.stringify(t.left),
          effectivePlan ? JSON.stringify(effectivePlan) : null,
          raw.offScreen ? 1 : 0, JSON.stringify(rawOut), ord++, now, now,
        );
        changed++;
      }
      // Remove tasks deleted from tasks.json (so deleted drafts never linger).
      const del = this.db.query("DELETE FROM tasks WHERE id = ?");
      for (const row of existingRows) if (!keep.has(row.id)) del.run(row.id);
      return { changed, total: keep.size };
    });
    const res = tx();
    return { ...res, rejected };
  }

  /** Update a task's steps in SQLite while enforcing immutability of plan.labels after plan.at. */
  updateTaskSteps(taskId: string, steps: Step[], now = Date.now()): Task | null {
    const row = this.db.query("SELECT * FROM tasks WHERE id = ?").get(taskId) as Record<string, unknown> | null;
    if (!row) return null;
    const plan = planOf(safeParse<unknown>(row.plan_json as string | null, null));
    if (plan) {
      const check = planLabelsMatch(plan, steps);
      if (!check.ok) throw new PlanChangedError([{ task_id: taskId, error: `${taskId}: ${check.error}` }]);
    }
    const raw = safeParse<Record<string, unknown>>(String(row.raw_json), {});
    const updatedRaw = { ...raw, steps, ...(plan ? { plan } : {}) };
    this.db.query("UPDATE tasks SET steps_json = ?, raw_json = ?, updated_at = ? WHERE id = ?").run(
      JSON.stringify(steps), JSON.stringify(updatedRaw), now, taskId,
    );
    return this.listTasks().find((t) => t.id === taskId) ?? null;
  }

  listTasks(): Task[] {
    const rows = this.db.query("SELECT * FROM tasks WHERE off_screen = 0 ORDER BY ord ASC").all() as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const plan = planOf(safeParse<unknown>(r.plan_json as string | null, null));
      return {
        id: String(r.id),
        title: String(r.title),
        status: String(r.status) as Task["status"],
        note: String(r.note),
        source: String(r.source),
        explain: String(r.explain),
        check: String(r.check_text),
        asks: safeParse<string[]>(String(r.asks_json), []),
        steps: safeParse<Task["steps"]>(String(r.steps_json), []),
        prs: safeParse<number[]>(String(r.prs_json), []),
        left: safeParse<string[]>(String(r.left_json), []),
        ...(plan ? { plan } : {}),
      };
    });
  }

  // ---- Approvals (preserves exact order of all 5 arrays) ----
  setWords(w: Words, now: number) {
    const tx = this.db.transaction(() => {
      this.db.query("DELETE FROM approvals").run();
      const ids = new Set([...w.approved, ...w.paused, ...w.started, ...w.checked, ...w.declined]);
      const idx = (arr: string[], id: string) => { const i = arr.indexOf(id); return i >= 0 ? i : null; };
      const ins = this.db.query(
        "INSERT INTO approvals(task_id, approved_ord, paused_ord, started_ord, checked_ord, declined_ord, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
      );
      for (const id of ids) {
        ins.run(id, idx(w.approved, id), idx(w.paused, id), idx(w.started, id), idx(w.checked, id), idx(w.declined, id), now);
      }
    });
    tx();
  }

  getWords(): Words {
    const rows = this.db.query("SELECT * FROM approvals").all() as Array<{
      task_id: string;
      approved_ord: number | null;
      paused_ord: number | null;
      started_ord: number | null;
      checked_ord: number | null;
      declined_ord: number | null;
    }>;
    const pick = (k: "approved_ord" | "paused_ord" | "started_ord" | "checked_ord" | "declined_ord") =>
      rows.filter((r) => r[k] !== null).sort((a, b) => (a[k] as number) - (b[k] as number)).map((r) => r.task_id);
    return {
      approved: pick("approved_ord"),
      paused: pick("paused_ord"),
      started: pick("started_ord"),
      checked: pick("checked_ord"),
      declined: pick("declined_ord"),
    };
  }

  // ---- Events (append-only) ----
  appendEvent(e: { ts?: number; kind: string; task_id?: string | null; host?: string | null; actor?: string | null; summary: string; data?: Record<string, unknown> | null }): EventRow {
    const ts = e.ts ?? Date.now();
    const res = this.db
      .query("INSERT INTO events(ts, kind, task_id, host, actor, summary, data_json) VALUES(?, ?, ?, ?, ?, ?, ?)")
      .run(ts, e.kind, e.task_id ?? null, e.host ?? null, e.actor ?? null, e.summary, e.data ? JSON.stringify(e.data) : null);
    // Keep table bounded to last 5,000 events so SQLite stays tiny forever (< 2 MB).
    const id = Number(res.lastInsertRowid);
    if (id % 200 === 0) this.db.query("DELETE FROM events WHERE id < ?").run(id - 5000);
    return { id, ts, kind: e.kind, task_id: e.task_id ?? null, host: e.host ?? null, actor: e.actor ?? null, summary: e.summary, data: e.data ?? null };
  }

  listEvents(limit = 150, afterId = 0): EventRow[] {
    const rows = afterId > 0
      ? (this.db.query("SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT ?").all(afterId, limit) as Array<Record<string, unknown>>)
      : (this.db.query("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      id: Number(r.id),
      ts: Number(r.ts),
      kind: String(r.kind),
      task_id: r.task_id == null ? null : String(r.task_id),
      host: r.host == null ? null : String(r.host),
      actor: r.actor == null ? null : String(r.actor),
      summary: String(r.summary),
      data: safeParse<Record<string, unknown> | null>(r.data_json as string | null, null),
    }));
  }

  // ---- Leases (push-based live worker/job truth with TTL) ----
  claimOrBeatLease(input: {
    lease_id?: string;
    task_id: string;
    worker_id: string;
    host: string;
    kind: LeaseKind;
    pid?: number | null;
    cwd?: string | null;
    label?: string | null;
    ttl_s?: number;
    now?: number;
  }): { lease: LeaseRow; created: boolean } {
    const now = input.now ?? Date.now();
    const ttlMs = Math.max(15, Math.min(3600, Math.round(input.ttl_s ?? 120))) * 1000;
    const id = input.lease_id || `${input.task_id}:${input.worker_id}:${input.kind}`;
    const existing = this.db.query("SELECT * FROM leases WHERE lease_id = ?").get(id) as LeaseRow | null;
    if (existing && existing.state === "active") {
      const expires = now + ttlMs;
      this.db.query("UPDATE leases SET heartbeat_at = ?, expires_at = ?, host = ?, pid = ?, cwd = ?, label = ? WHERE lease_id = ?").run(
        now, expires, input.host, input.pid ?? existing.pid, input.cwd ?? existing.cwd, input.label ?? existing.label, id,
      );
      return { lease: { ...existing, host: input.host, pid: input.pid ?? existing.pid, cwd: input.cwd ?? existing.cwd, label: input.label ?? existing.label, heartbeat_at: now, expires_at: expires }, created: false };
    }
    const row: LeaseRow = {
      lease_id: id,
      task_id: input.task_id,
      worker_id: input.worker_id,
      host: input.host,
      kind: input.kind,
      pid: input.pid ?? null,
      cwd: input.cwd ?? null,
      label: input.label ?? null,
      started_at: now,
      heartbeat_at: now,
      expires_at: now + ttlMs,
      state: "active",
    };
    this.db.query(`
      INSERT INTO leases(lease_id, task_id, worker_id, host, kind, pid, cwd, label, started_at, heartbeat_at, expires_at, state)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(lease_id) DO UPDATE SET
        task_id=excluded.task_id, worker_id=excluded.worker_id, host=excluded.host, kind=excluded.kind,
        pid=excluded.pid, cwd=excluded.cwd, label=excluded.label, started_at=excluded.started_at,
        heartbeat_at=excluded.heartbeat_at, expires_at=excluded.expires_at, state='active'
    `).run(row.lease_id, row.task_id, row.worker_id, row.host, row.kind, row.pid, row.cwd, row.label, row.started_at, row.heartbeat_at, row.expires_at, row.state);
    return { lease: row, created: true };
  }

  releaseLease(leaseId: string, now = Date.now()): LeaseRow | null {
    const existing = this.db.query("SELECT * FROM leases WHERE lease_id = ?").get(leaseId) as LeaseRow | null;
    if (!existing) return null;
    this.db.query("UPDATE leases SET state = 'released', heartbeat_at = ? WHERE lease_id = ?").run(now, leaseId);
    return { ...existing, state: "released", heartbeat_at: now };
  }

  reapExpiredLeases(now = Date.now()): LeaseRow[] {
    const expired = this.db.query("SELECT * FROM leases WHERE state = 'active' AND expires_at < ?").all(now) as LeaseRow[];
    if (expired.length) this.db.query("UPDATE leases SET state = 'expired' WHERE state = 'active' AND expires_at < ?").run(now);
    return expired;
  }

  listActiveLeases(now = Date.now()): LeaseRow[] {
    return this.db.query("SELECT * FROM leases WHERE state = 'active' AND expires_at >= ? ORDER BY started_at ASC").all(now) as LeaseRow[];
  }

  // ---- Slots (admission control semaphores) ----
  reapExpiredSlots(now = Date.now()): SlotRow[] {
    const expired = this.db.query("SELECT * FROM slots WHERE expires_at < ?").all(now) as SlotRow[];
    if (expired.length) this.db.query("DELETE FROM slots WHERE expires_at < ?").run(now);
    return expired;
  }

  listActiveSlots(host?: string, now = Date.now()): SlotRow[] {
    return host
      ? (this.db.query("SELECT * FROM slots WHERE host = ? AND expires_at >= ? ORDER BY acquired_at ASC").all(host, now) as SlotRow[])
      : (this.db.query("SELECT * FROM slots WHERE expires_at >= ? ORDER BY acquired_at ASC").all(now) as SlotRow[]);
  }

  insertSlot(slot: SlotRow) {
    this.db.query(`
      INSERT INTO slots(slot_id, host, kind, task_id, worker_id, pid, acquired_at, heartbeat_at, expires_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slot_id) DO UPDATE SET heartbeat_at = excluded.heartbeat_at, expires_at = excluded.expires_at
    `).run(slot.slot_id, slot.host, slot.kind, slot.task_id, slot.worker_id, slot.pid, slot.acquired_at, slot.heartbeat_at, slot.expires_at);
  }

  releaseSlot(slotId: string): SlotRow | null {
    const existing = this.db.query("SELECT * FROM slots WHERE slot_id = ?").get(slotId) as SlotRow | null;
    if (!existing) return null;
    this.db.query("DELETE FROM slots WHERE slot_id = ?").run(slotId);
    return existing;
  }

  // ---- Host metrics ----
  upsertHostMetrics(m: HostMetricRow) {
    this.db.query(`
      INSERT INTO host_metrics(
        host, ts, ok, error, cores, cpu_pct, cpu_avg3_pct, load1, load5,
        psi_cpu_some, psi_mem_some, ram_total_mb, ram_avail_mb, swap_total_mb, swap_used_mb,
        disk_free_gb, gates_running, slots_total, slots_busy, verdict, pressure, hogs_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host) DO UPDATE SET
        ts=excluded.ts, ok=excluded.ok, error=excluded.error, cores=excluded.cores,
        cpu_pct=excluded.cpu_pct, cpu_avg3_pct=excluded.cpu_avg3_pct, load1=excluded.load1, load5=excluded.load5,
        psi_cpu_some=excluded.psi_cpu_some, psi_mem_some=excluded.psi_mem_some,
        ram_total_mb=excluded.ram_total_mb, ram_avail_mb=excluded.ram_avail_mb,
        swap_total_mb=excluded.swap_total_mb, swap_used_mb=excluded.swap_used_mb,
        disk_free_gb=excluded.disk_free_gb, gates_running=excluded.gates_running,
        slots_total=excluded.slots_total, slots_busy=excluded.slots_busy,
        verdict=excluded.verdict, pressure=excluded.pressure, hogs_json=excluded.hogs_json
    `).run(
      m.host, m.ts, m.ok ? 1 : 0, m.error, m.cores, m.cpu_pct, m.cpu_avg3_pct, m.load1, m.load5,
      m.psi_cpu_some, m.psi_mem_some, m.ram_total_mb, m.ram_avail_mb, m.swap_total_mb, m.swap_used_mb,
      m.disk_free_gb, m.gates_running ? 1 : 0, m.slots_total, m.slots_busy, m.verdict, m.pressure, JSON.stringify(m.hogs),
    );
  }

  listHostMetrics(): HostMetricRow[] {
    const rows = this.db.query("SELECT * FROM host_metrics ORDER BY host ASC").all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      host: String(r.host),
      ts: Number(r.ts),
      ok: Number(r.ok) === 1,
      error: r.error == null ? null : String(r.error),
      cores: Number(r.cores),
      cpu_pct: Number(r.cpu_pct),
      cpu_avg3_pct: Number(r.cpu_avg3_pct),
      load1: Number(r.load1),
      load5: Number(r.load5),
      psi_cpu_some: r.psi_cpu_some == null ? null : Number(r.psi_cpu_some),
      psi_mem_some: r.psi_mem_some == null ? null : Number(r.psi_mem_some),
      ram_total_mb: Number(r.ram_total_mb),
      ram_avail_mb: Number(r.ram_avail_mb),
      swap_total_mb: Number(r.swap_total_mb),
      swap_used_mb: Number(r.swap_used_mb),
      disk_free_gb: r.disk_free_gb == null ? null : Number(r.disk_free_gb),
      gates_running: Number(r.gates_running) === 1,
      slots_total: Number(r.slots_total),
      slots_busy: Number(r.slots_busy),
      verdict: String(r.verdict),
      pressure: String(r.pressure) as HostMetricRow["pressure"],
      hogs: safeParse<MemHog[]>(String(r.hogs_json), []),
    }));
  }

  // ---- Facts (explicit freshness / honesty layer) ----
  setFact(f: { key: string; value: unknown; source: string; observed_at: number | null; ttl_ms: number; status?: FactStatus; error?: string | null }) {
    const status: FactStatus = f.status ?? (f.observed_at == null ? "unread" : "fresh");
    this.db.query(`
      INSERT INTO facts(key, value_json, source, observed_at, ttl_ms, status, error)
      VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json=excluded.value_json, source=excluded.source, observed_at=excluded.observed_at,
        ttl_ms=excluded.ttl_ms, status=excluded.status, error=excluded.error
    `).run(f.key, f.value === undefined ? null : JSON.stringify(f.value), f.source, f.observed_at, f.ttl_ms, status, f.error ?? null);
  }

  listFacts(now = Date.now()): FactRow[] {
    const rows = this.db.query("SELECT * FROM facts ORDER BY key ASC").all() as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const observedAt = r.observed_at == null ? null : Number(r.observed_at);
      const ttlMs = Number(r.ttl_ms);
      const rawStatus = String(r.status) as FactStatus;
      let status: FactStatus = rawStatus;
      if (rawStatus === "fresh" && (observedAt == null || now - observedAt > ttlMs)) status = "stale";
      return {
        key: String(r.key),
        value: safeParse<unknown>(r.value_json as string | null, null),
        source: String(r.source),
        observed_at: observedAt,
        ttl_ms: ttlMs,
        status,
        error: r.error == null ? null : String(r.error),
      };
    });
  }

  getTaskFirstSeenMap(): Map<string, number> {
    const rows = this.db.query("SELECT id, first_seen_at, updated_at FROM tasks").all() as Array<{ id: string; first_seen_at: number | null; updated_at: number }>;
    return new Map(rows.map((r) => [r.id, r.first_seen_at ?? r.updated_at]));
  }

  // ---- TommosCRM/gates PRs waiting on owner approval ----
  listOpenGatesPrs(): GatesPrRow[] {
    return this.db.query("SELECT * FROM gates_prs WHERE state = 'open' ORDER BY created_at ASC, pr_number ASC").all() as GatesPrRow[];
  }

  markGatesPrPushed(prNumber: number, cycleKey: string) {
    this.db.query("UPDATE gates_prs SET pushed_cycle_key = ? WHERE pr_number = ?").run(cycleKey, prNumber);
  }

  syncGatesPrs(params: {
    repo: string;
    openPrs: GatesPrRaw[];
    approverLogins: readonly string[];
    now: number;
  }): { waiting: GatesPrRow[]; toPush: Array<{ row: GatesPrRow; cycleKey: string }>; enteredNumbers: number[]; resolvedNumbers: number[] } {
    const tx = this.db.transaction(() => {
      const existing = this.db.query("SELECT * FROM gates_prs").all() as GatesPrRow[];
      const existingByNum = new Map(existing.map((r) => [r.pr_number, r]));
      const seenOpenNums = new Set<number>();
      const toPush: Array<{ row: GatesPrRow; cycleKey: string }> = [];
      const enteredNumbers: number[] = [];
      const resolvedNumbers: number[] = [];

      const upsert = this.db.query(`
        INSERT INTO gates_prs (
          pr_number, repo, title, url, author, head_sha, created_at, updated_at,
          is_draft, approved_by_owner, state, pushed_cycle_key, first_seen_at, last_seen_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pr_number) DO UPDATE SET
          repo = excluded.repo, title = excluded.title, url = excluded.url, author = excluded.author,
          head_sha = excluded.head_sha, created_at = excluded.created_at, updated_at = excluded.updated_at,
          is_draft = excluded.is_draft, approved_by_owner = excluded.approved_by_owner, state = excluded.state,
          pushed_cycle_key = excluded.pushed_cycle_key, last_seen_at = excluded.last_seen_at, resolved_at = excluded.resolved_at
      `);

      for (const pr of params.openPrs) {
        seenOpenNums.add(pr.number);
        const prev = existingByNum.get(pr.number);
        const approved = isApprovedByOwner(pr, params.approverLogins);
        const draft = Boolean(pr.isDraft);
        const waiting = !draft && !approved;
        const cycleKey = gatesCycleKey(pr);
        const author = pr.author?.login?.trim() || "";
        const headSha = (pr.headRefOid || "").trim();
        const updatedAt = pr.updatedAt || pr.createdAt;

        if (waiting) {
          if (!prev || prev.state !== "open") enteredNumbers.push(pr.number);
          const pushedKey = prev?.pushed_cycle_key ?? null;
          upsert.run(
            pr.number, params.repo, pr.title, pr.url, author, headSha, pr.createdAt, updatedAt,
            0, 0, "open", pushedKey, prev?.first_seen_at ?? params.now, params.now, null,
          );
          if (pushedKey !== cycleKey) {
            const row = this.db.query("SELECT * FROM gates_prs WHERE pr_number = ?").get(pr.number) as GatesPrRow;
            toPush.push({ row, cycleKey });
          }
        } else {
          if (prev?.state === "open") resolvedNumbers.push(pr.number);
          upsert.run(
            pr.number, params.repo, pr.title, pr.url, author, headSha, pr.createdAt, updatedAt,
            draft ? 1 : 0, approved ? 1 : 0, "resolved", null, prev?.first_seen_at ?? params.now, params.now,
            prev?.resolved_at ?? params.now,
          );
        }
      }

      const resolveMissing = this.db.query("UPDATE gates_prs SET state = 'resolved', pushed_cycle_key = NULL, resolved_at = ? WHERE pr_number = ?");
      for (const prev of existing) {
        if (prev.state === "open" && !seenOpenNums.has(prev.pr_number)) {
          resolveMissing.run(params.now, prev.pr_number);
          resolvedNumbers.push(prev.pr_number);
        }
      }

      return { waiting: this.listOpenGatesPrs(), toPush, enteredNumbers, resolvedNumbers };
    });

    return tx();
  }
}
