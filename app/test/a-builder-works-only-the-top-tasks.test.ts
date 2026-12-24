/**
 * The hook of Agent: a builder starts only in the turn of Yura's order (check/a-builder-works-only-the-top-tasks.py); the rule
 * itself is daemon/the-turn.mjs, the one the CPU guard reads too. The plan here is invented.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";

const SCRIPT = join(import.meta.dir, "../../check/a-builder-works-only-the-top-tasks.py");
const FIXTURE = join(import.meta.dir, "fixtures/the-turn");
const root = mkdtempSync(join(tmpdir(), "the-turn-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// The record of busy plan-live writes (busy.mjs); the hook never renews it here (MEANDER_REFRESH=false), so no test runs the live daemon.
const busyFile = (tasks: Record<string, unknown[]>, at = new Date().toISOString()) => { const f = join(root, "busy-" + Math.random().toString(36).slice(2) + ".json"); writeFileSync(f, JSON.stringify({ at, tasks, unread: {} })); return f; };
const NOBODY = busyFile({});
const IN_CHECK = [{ kind: "gates", pr: 3600, text: "PR #3600 in check (check in_progress)" }];

const hook = (input: Record<string, unknown>, env: Record<string, string> = {}, plan = FIXTURE) => {
  const done = spawnSync("python3", [SCRIPT], {
    input: JSON.stringify({ tool_name: "Agent", tool_input: input }), encoding: "utf8",
    env: { ...process.env, MEANDER_PLAN: plan, MEANDER_LOAD: "0", MEANDER_CORES: "8", MEANDER_BUSY: NOBODY, MEANDER_REFRESH: "false", MEANDER_PLACES: join(root, "places-" + Math.random().toString(36).slice(2) + ".json"), ...env },
  });
  expect(done.status).toBe(0);
  return done.stdout.trim() ? (JSON.parse(done.stdout).hookSpecificOutput.permissionDecisionReason as string) : "";
};
const brief = (task: string) => ({ subagent_type: "general-purpose", prompt: "Build it.\ntask: " + task + "\nmore words" });

describe("the hook of Agent reads the one rule of the turn", () => {
  it("allows the top task and refuses the one below it, naming the top task and what the record counted", () => {
    expect(hook(brief("top"))).toBe("");
    const no = hook(brief("lower"));
    expect(no).toContain("«top» (1): not busy: nobody works");
    expect(no).toMatch(/split/i);
  });

  it("allows the lower task while the record holds the top one busy, the load under 70% of the cores", () => {
    const busy = busyFile({ top: IN_CHECK });
    expect(hook(brief("lower"), { MEANDER_BUSY: busy })).toBe("");
    expect(hook(brief("top"), { MEANDER_LOAD: "6", MEANDER_BUSY: busy })).toContain("70%");
    expect(hook(brief("lower"), { MEANDER_LOAD: "6", MEANDER_BUSY: busy })).toBe("");
  });

  it("has no limit of two: the third task gets a builder when the record holds the two above it busy", () => {
    const dir = join(root, "three");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "yuri.json"), JSON.stringify({ approved: ["a", "b", "c"], paused: [] }));
    writeFileSync(join(dir, "tasks.json"), JSON.stringify([{ id: "a", status: "running" }, { id: "b", status: "running" }, { id: "c", status: "running" }]));
    expect(hook(brief("c"), { MEANDER_BUSY: busyFile({ a: IN_CHECK, b: IN_CHECK }) }, dir)).toBe("");
  });

  it("keeps: a brief with no «task:» line is refused, a read-only agent passes, another tool passes", () => {
    expect(hook({ subagent_type: "general-purpose", prompt: "Build it." })).toContain("task: <id>");
    expect(hook({ subagent_type: "Explore", prompt: "Look." })).toBe("");
    const other = spawnSync("python3", [SCRIPT], { input: JSON.stringify({ tool_name: "Bash", tool_input: {} }), encoding: "utf8" });
    expect(other.stdout.trim()).toBe("");
  });

  it("refuses on its own error (fail-closed): a plan it cannot read", () => {
    expect(hook(brief("top"), {}, join(root, "nowhere"))).toContain("could not read the plan");
  });
});

describe("a message that wakes a builder goes by the same rule (24 Dec 06:16: a stopped builder of a lower task was woken past it)", () => {
  const say = (to: string, message: unknown, env: Record<string, string> = {}) => {
    const done = spawnSync("python3", [SCRIPT], {
      input: JSON.stringify({ tool_name: "SendMessage", tool_input: { to, summary: "s", message } }), encoding: "utf8",
      env: { ...process.env, MEANDER_PLAN: FIXTURE, MEANDER_LOAD: "0", MEANDER_CORES: "8", MEANDER_BUSY: NOBODY, MEANDER_REFRESH: "false", MEANDER_PLACES: join(root, "places-" + Math.random().toString(36).slice(2) + ".json"), ...env },
    });
    expect(done.status).toBe(0);
    return done.stdout.trim() ? (JSON.parse(done.stdout).hookSpecificOutput.permissionDecisionReason as string) : "";
  };
  const BUILDER = "a0123456789abcdef";

  it("refuses the builder of a lower task while the top one can take the cores, and lets the top one through", () => {
    expect(say(BUILDER, "task: lower\ngo on")).toContain("«top» (1): not busy: nobody works");
    expect(say(BUILDER, "task: top\ngo on")).toBe("");
    expect(say(BUILDER, "task: lower\ngo on", { MEANDER_BUSY: busyFile({ top: IN_CHECK }) })).toBe("");
  });

  it("refuses a message to a builder that names no task", () => {
    expect(say(BUILDER, "go on")).toContain("task: <id>");
  });

  it("lets a message through to a builder that already works on the task it names, whatever the load: it wakes nobody", () => {
    const works = busyFile({ top: [{ kind: "builder", n: 1, text: "builder a0123456… since 22:19" }, ...IN_CHECK] });
    expect(say(BUILDER, "task: top\ngo on", { MEANDER_LOAD: "8", MEANDER_BUSY: works })).toBe("");
    expect(say("afedcba9876543210", "task: top\ngo on", { MEANDER_LOAD: "8", MEANDER_BUSY: works })).not.toBe("");
    const old = busyFile({ lower: [{ kind: "builder", n: 1, text: "builder a0123456… since 22:19" }] }, "2026-12-24T00:00:00Z");
    expect(say(BUILDER, "task: lower\ngo on", { MEANDER_BUSY: old })).not.toBe("");
  });

  it("lets a stop through at any time, and a message to another session", () => {
    expect(say(BUILDER, "stop: lower\nCommit and stop.")).toBe("");
    expect(say("uds:/run/user/1000/cc-socks/1.sock", "hello")).toBe("");
    expect(say("main", "done")).toBe("");
  });
});
