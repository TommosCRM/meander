/**
 * The plan of Meander is written true (Yuri, 2026-12-15, the lead-dispatcher pilot: «tasks.json refuses "runs" by hand
 * and "waits for Yuri" with no asks»): the hook of Write and Edit, check/the-plan-is-written-true.py. A text check; the
 * plan here is invented.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";

const root = mkdtempSync(join(tmpdir(), "the-plan-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const SCRIPT = join(import.meta.dir, "../../check/the-plan-is-written-true.py");
const file = join(root, "inbox", "plan", "tasks.json");
mkdirSync(join(root, "inbox", "plan"), { recursive: true });

type Task = Record<string, unknown>;
const task = (more: Task): Task => ({ id: "kite", title: "Kites", status: "running", steps: [], asks: [], left: [], note: "", ...more });
const hook = (tool: string, input: Record<string, unknown>) => {
  const done = spawnSync("python3", [SCRIPT], { input: JSON.stringify({ tool_name: tool, tool_input: input }), encoding: "utf8" });
  return done.stdout.trim() ? (JSON.parse(done.stdout).hookSpecificOutput.permissionDecisionReason as string) : "";
};
const write = (tasks: Task[], path = file) => hook("Write", { file_path: path, content: JSON.stringify(tasks, null, 1) });

describe("the plan of Meander refuses a hand-written «runs» and a wait for Yuri with no asks", () => {
  it("refuses a step that carries «runs»", () => {
    expect(write([task({ steps: [{ label: "Build", runs: true }] })])).toContain("«runs» by hand");
    expect(write([task({ steps: [{ label: "Build", done: false, pr: 12, is: "check" }] })])).toBe("");
  });

  it("refuses a task that waits for Yuri and has no asks, in each way of saying it", () => {
    for (const words of ["Ждёт: ты — ответ", "Ждёт: твой ответ на вопрос", "Ждёт: Юра", "Ждёт: деплой #1; Ждёт: ты"]) {
      expect(write([task({ left: [words] })]), words).toContain("waits for Yuri");
      expect(write([task({ note: "12:00. " + words })]), words).toContain("waits for Yuri");
    }
  });

  it("passes the same task with an ask, a task that is done, and a wait for something else", () => {
    expect(write([task({ left: ["Ждёт: ты"], asks: [{ text: "Which kite?" }] })])).toBe("");
    expect(write([task({ left: ["Ждёт: ты"], status: "done" })])).toBe("");
    expect(write([task({ left: ["Ждёт: деплой #3603 (слит 13:16)", "Ждёт: Wintermute"], note: "твоё «да» записано" })])).toBe("");
  });

  it("refuses only what the write adds: a fault the file already has stays", () => {
    const old = [task({ id: "old", left: ["Ждёт: ты"] })];
    writeFileSync(file, JSON.stringify(old, null, 1));
    expect(write([...old, task({ id: "fresh" })])).toBe("");
    expect(write([...old, task({ id: "fresh", steps: [{ label: "x", runs: false }] })])).toContain("fresh");
  });

  it("reads an Edit as the file it makes", () => {
    writeFileSync(file, JSON.stringify([task({ left: [] })], null, 1));
    const edit = (to: string) => hook("Edit", { file_path: file, old_string: '"left": []', new_string: to });
    expect(edit('"left": ["Ждёт: ты"]')).toContain("waits for Yuri");
    expect(edit('"left": ["Ждёт: CI"]')).toBe("");
  });

  it("touches no other file, a text that is no JSON, or an Edit of a text that is not there", () => {
    expect(write([task({ left: ["Ждёт: ты"] })], join(root, "other.json"))).toBe("");
    expect(hook("Write", { file_path: file, content: "{ not json" })).toBe("");
    expect(hook("Edit", { file_path: file, old_string: "nothing like it", new_string: "x" })).toBe("");
  });
});
