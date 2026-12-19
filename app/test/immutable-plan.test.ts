import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeanderDB, PlanChangedError } from "../src/db";
import { barOf, tasksOf, type Step, type TaskPlan } from "../src/plan";
import { theApp } from "../src/server";

const PLAN: TaskPlan = {
  at: "2026-12-19T00:44:12.607Z",
  labels: ["Design", "Build", "Verify"],
};

const step = (label: string, over: Partial<Step> = {}): Step => ({
  label,
  done: false,
  runs: false,
  red: false,
  waits: false,
  unproven: false,
  unread: false,
  hand: false,
  ...over,
});

describe("Immutable task plan { at, labels }", () => {
  test("round-trips plan through tasksOf -> SQLite -> listTasks and raw_json without loss", () => {
    const raw = [
      {
        id: "t1",
        title: "Immutable Task",
        status: "running",
        steps: [
          { label: "Design", done: true },
          { label: "Build", done: false },
          { label: "Verify", done: false },
        ],
        plan: PLAN,
      },
      {
        id: "t2",
        title: "Legacy Task (no plan)",
        status: "new",
        steps: [{ label: "Draft", done: false }],
      },
    ];
    const parsed = tasksOf(JSON.stringify(raw));
    expect(parsed[0]!.plan).toEqual(PLAN);
    expect(parsed[1]!.plan).toBeUndefined();

    const db = new MeanderDB(":memory:");
    const res = db.replaceTasksFromJson(raw, parsed, 1000);
    expect(res.rejected).toEqual([]);
    expect(res.changed).toBe(2);

    const out = db.listTasks();
    expect(out[0]!.plan).toEqual(PLAN);
    expect(out[1]!.plan).toBeUndefined();

    const storedRaw = JSON.parse(
      (db.db.query("SELECT raw_json FROM tasks WHERE id = 't1'").get() as { raw_json: string }).raw_json,
    ) as Record<string, unknown>;
    expect(storedRaw.plan).toEqual(PLAN);
    db.close();
  });

  test("additive migration adds plan_json to an existing SQLite DB safely", () => {
    const dir = mkdtempSync(join(tmpdir(), "m2-mig-"));
    const file = join(dir, "meander.sqlite");
    try {
      const legacy = new Database(file, { create: true });
      legacy.exec(`
        CREATE TABLE tasks (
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
          off_screen INTEGER NOT NULL DEFAULT 0,
          raw_json TEXT NOT NULL DEFAULT '{}',
          ord INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `);
      legacy.query(
        "INSERT INTO tasks (id, title, status, ord, updated_at) VALUES ('old', 'Old Task', 'new', 0, 1)",
      ).run();
      legacy.close();

      const db = new MeanderDB(file);
      const cols = db.db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === "plan_json")).toBe(true);
      const tasks = db.listTasks();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.id).toBe("old");
      expect(tasks[0]!.plan).toBeUndefined();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects step add, remove, rename, and plan mutation after plan.at while allowing done/status updates", () => {
    const db = new MeanderDB(":memory:");
    const initial = [
      {
        id: "t1",
        title: "Task",
        status: "running",
        steps: [
          { label: "Design", done: false },
          { label: "Build", done: false },
          { label: "Verify", done: false },
        ],
        plan: PLAN,
      },
    ];
    expect(db.replaceTasksFromJson(initial, tasksOf(JSON.stringify(initial)), 1000).rejected).toEqual([]);

    // Marking existing step done & changing status is allowed
    const progressed = [
      {
        ...initial[0]!,
        status: "running",
        steps: [
          { label: "Design", done: true },
          { label: "Build", done: true },
          { label: "Verify", done: false },
        ],
      },
    ];
    expect(db.replaceTasksFromJson(progressed, tasksOf(JSON.stringify(progressed)), 2000).rejected).toEqual([]);
    expect(db.listTasks()[0]!.steps.filter((s) => s.done).map((s) => s.label)).toEqual(["Design", "Build"]);

    // Adding a step is rejected
    const added = [
      {
        ...progressed[0]!,
        steps: [...progressed[0]!.steps, { label: "Scope Creep", done: false }],
      },
    ];
    const rAdd = db.replaceTasksFromJson(added, tasksOf(JSON.stringify(added)), 3000);
    expect(rAdd.rejected).toHaveLength(1);
    expect(rAdd.rejected[0]!.error).toContain("PLAN CHANGED");

    // Removing a step is rejected
    const removed = [{ ...progressed[0]!, steps: progressed[0]!.steps.slice(0, 2) }];
    const rRem = db.replaceTasksFromJson(removed, tasksOf(JSON.stringify(removed)), 3000);
    expect(rRem.rejected).toHaveLength(1);
    expect(rRem.rejected[0]!.error).toContain("PLAN CHANGED");

    // Renaming a step is rejected
    const renamed = [
      {
        ...progressed[0]!,
        steps: [
          { label: "Design", done: true },
          { label: "Build v2", done: true },
          { label: "Verify", done: false },
        ],
      },
    ];
    const rRen = db.replaceTasksFromJson(renamed, tasksOf(JSON.stringify(renamed)), 3000);
    expect(rRen.rejected).toHaveLength(1);
    expect(rRen.rejected[0]!.error).toContain("PLAN CHANGED");

    // Dropping plan is rejected
    const dropped = [{ ...progressed[0]!, plan: undefined }];
    const rDrop = db.replaceTasksFromJson(dropped, tasksOf(JSON.stringify(dropped)), 3000);
    expect(rDrop.rejected).toHaveLength(1);
    expect(rDrop.rejected[0]!.error).toContain("PLAN CHANGED");

    // Direct updateTaskSteps enforces the same rule
    expect(() =>
      db.updateTaskSteps("t1", [step("Design", { done: true }), step("Extra")], 4000),
    ).toThrow(PlanChangedError);

    // Direct updateTaskSteps allows marking remaining step done
    const ok = db.updateTaskSteps(
      "t1",
      [step("Design", { done: true }), step("Build", { done: true }), step("Verify", { done: true })],
      5000,
    );
    expect(ok?.steps.every((s) => s.done)).toBe(true);
    db.close();
  });

  test("server API returns 409 PLAN CHANGED on sync and step mutation violations", async () => {
    const ORIGIN = "https://meander.example";
    const TOKEN = "test-agent-token-0123456789abcdef";
    const planDir = mkdtempSync(join(tmpdir(), "m2-plan-"));
    const pages = mkdtempSync(join(tmpdir(), "m2-pages-"));
    const state = mkdtempSync(join(tmpdir(), "m2-state-"));
    for (const f of ["app.html", "signin.html"]) writeFileSync(join(pages, f), f);

    const initial = [
      {
        id: "t1",
        title: "Planned Task",
        status: "running",
        steps: [
          { label: "Design", done: false },
          { label: "Build", done: false },
          { label: "Verify", done: false },
        ],
        plan: PLAN,
      },
    ];
    writeFileSync(join(planDir, "tasks.json"), JSON.stringify(initial));
    writeFileSync(join(planDir, "yuri.json"), JSON.stringify({ approved: ["t1"], paused: [], started: [], checked: [], declined: [] }));

    const app = theApp({
      planDir,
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

    // Mutate steps via /api/tasks/t1/steps: marking done succeeds
    const rOk = await app.fetch(new Request(ORIGIN + "/api/tasks/t1/steps", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        steps: [
          { label: "Design", done: true },
          { label: "Build", done: false },
          { label: "Verify", done: false },
        ],
      }),
    }));
    expect(rOk.status).toBe(200);

    // Mutate steps via /api/tasks/t1/steps: adding step returns 409 PLAN CHANGED
    const rBad = await app.fetch(new Request(ORIGIN + "/api/tasks/t1/steps", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        steps: [
          { label: "Design", done: true },
          { label: "Build", done: false },
          { label: "Verify", done: false },
          { label: "Bonus", done: true },
        ],
      }),
    }));
    expect(rBad.status).toBe(409);
    const badJson = await rBad.json() as { ok: boolean; error: string };
    expect(badJson.ok).toBe(false);
    expect(badJson.error).toBe("PLAN CHANGED");

    // Syncing tasks.json with a changed step returns 409 PLAN CHANGED
    writeFileSync(join(planDir, "tasks.json"), JSON.stringify([
      { ...initial[0]!, steps: [...initial[0]!.steps, { label: "Bonus", done: true }] },
    ]));
    const rSync = await app.fetch(new Request(ORIGIN + "/api/tasks/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    }));
    expect(rSync.status).toBe(409);
    const syncJson = await rSync.json() as { ok: boolean; error: string; violations: unknown[] };
    expect(syncJson.ok).toBe(false);
    expect(syncJson.error).toBe("PLAN CHANGED");
    expect(syncJson.violations).toHaveLength(1);
    // Stored task remains intact
    expect(app.view.tasks[0]!.steps.map((s) => s.label)).toEqual(PLAN.labels);

    rmSync(planDir, { recursive: true, force: true });
    rmSync(pages, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  test("barOf counts only done steps matching plan.labels and falls back cleanly without plan", () => {
    const steps = [
      step("Design", { done: true }),
      step("Build", { done: false }),
      step("Verify", { done: false }),
      step("Sneaky Extra", { done: true }),
    ];
    // With plan: only Design is counted among the 3 planned labels
    expect(barOf(steps, PLAN)).toBe("1/3");

    // Without plan: existing behavior counts all 4 steps
    expect(barOf(steps)).toBe("2/4");

    // Unread planned step reduces denominator cleanly
    expect(
      barOf(
        [step("Design", { done: true }), step("Build", { unread: true }), step("Verify")],
        PLAN,
      ),
    ).toBe("1/2 · 1 не прочитано");

    // Missing planned step keeps plan.labels.length as denominator
    expect(barOf([step("Design", { done: true }), step("Build")], PLAN)).toBe("1/3");
  });
});
