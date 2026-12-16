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

const hook = (input: Record<string, unknown>, env: Record<string, string> = {}, plan = FIXTURE) => {
  const done = spawnSync("python3", [SCRIPT], {
    input: JSON.stringify({ tool_name: "Agent", tool_input: input }), encoding: "utf8",
    env: { ...process.env, MEANDER_PLAN: plan, MEANDER_LOAD: "0", MEANDER_CORES: "8", ...env },
  });
  expect(done.status).toBe(0);
  return done.stdout.trim() ? (JSON.parse(done.stdout).hookSpecificOutput.permissionDecisionReason as string) : "";
};
const brief = (task: string) => ({ subagent_type: "general-purpose", prompt: "Build it.\ntask: " + task + "\nmore words" });

describe("the hook of Agent reads the one rule of the turn", () => {
  it("allows the top task and refuses the one below it, naming the top task that is not full", () => {
    expect(hook(brief("top"))).toBe("");
    const no = hook(brief("lower"));
    expect(no).toContain("«top»");
    expect(no).toMatch(/split/i);
    expect(no).toContain("«full»");
  });

  it("allows the lower task once the top one writes a fresh «full», the load under 70% of the cores", () => {
    const dir = join(root, "full");
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(FIXTURE, "yuri.json"), join(dir, "yuri.json"));
    const full = { why: "its PR waits for the deploy of #3600", at: new Date().toISOString() };
    writeFileSync(join(dir, "tasks.json"), JSON.stringify([{ id: "top", status: "running", steps: [], full }, { id: "lower", status: "running", steps: [] }]));
    expect(hook(brief("lower"), {}, dir)).toBe("");
    expect(hook(brief("top"), { MEANDER_LOAD: "6" }, dir)).toContain("70%");
    expect(hook(brief("lower"), { MEANDER_LOAD: "6" }, dir)).toBe("");
  });

  it("has no limit of two: the third task gets a builder when the two above it are full", () => {
    const dir = join(root, "three");
    mkdirSync(dir, { recursive: true });
    const full = { why: "its PR waits for the deploy of #3600", at: new Date().toISOString() };
    writeFileSync(join(dir, "yuri.json"), JSON.stringify({ approved: ["a", "b", "c"], paused: [] }));
    writeFileSync(join(dir, "tasks.json"), JSON.stringify([{ id: "a", status: "running", full }, { id: "b", status: "running", full }, { id: "c", status: "running" }]));
    expect(hook(brief("c"), {}, dir)).toBe("");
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
