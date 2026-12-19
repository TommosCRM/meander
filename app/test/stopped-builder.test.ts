import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedAtOf, subagentParentOf } from "../../daemon/busy.mjs";
import { scanWorkers } from "../../daemon/record.mjs";

describe("stopped builder detection for .output symlinks", () => {
  test("subagentParentOf resolves .output symlink to parent session transcript and agent id", () => {
    const dir = mkdtempSync(join(tmpdir(), "m2-stop-"));
    try {
      const subDir = join(dir, "proj", "sess-1", "subagents");
      const tasksDir = join(dir, "tmp", "sess-2", "tasks");
      mkdirSync(subDir, { recursive: true });
      mkdirSync(tasksDir, { recursive: true });
      const target = join(subDir, "agent-abc123.jsonl");
      const link = join(tasksDir, "abc123.output");
      writeFileSync(target, '{"timestamp":"2026-12-19T12:00:00.000Z","message":{"content":"task: my-task"}}\n');
      symlinkSync(target, link);

      expect(subagentParentOf(link, realpathSync)).toEqual({
        parent: join(realpathSync(dir), "proj", "sess-1.jsonl"),
        id: "abc123",
      });
      // Without realpath resolution, a .output path does not match.
      expect(subagentParentOf(link)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scanWorkers immediately drops a builder whose .output symlink has killed/completed in parent transcript", () => {
    const dir = mkdtempSync(join(tmpdir(), "m2-scan-"));
    try {
      const projDir = join(dir, "proj");
      const subDir = join(projDir, "sess-1", "subagents");
      const tasksDir = join(dir, "tmp", "tasks");
      mkdirSync(subDir, { recursive: true });
      mkdirSync(tasksDir, { recursive: true });

      const parent = join(projDir, "sess-1.jsonl");
      const killedFile = join(subDir, "agent-killed1.jsonl");
      const liveFile = join(subDir, "agent-live1.jsonl");
      const killedLink = join(tasksDir, "killed1.output");
      const liveLink = join(tasksDir, "live1.output");

      const startMs = Date.parse("2026-12-19T12:00:00.000Z");
      const stopIso = "2026-12-19T12:01:51.502Z";
      writeFileSync(
        killedFile,
        `{"timestamp":"2026-12-19T12:00:00.000Z","message":{"content":"task: stopped-task"}}\n{"type":"assistant","message":{"stop_reason":"tool_use"}}\n`,
      );
      writeFileSync(
        liveFile,
        `{"timestamp":"2026-12-19T12:00:00.000Z","message":{"content":"task: live-task"}}\n{"type":"assistant","message":{"stop_reason":"tool_use"}}\n`,
      );
      writeFileSync(
        parent,
        `{"type":"queue-operation","operation":"enqueue","timestamp":"${stopIso}","content":"<task-notification>\\n<task-id>killed1</task-id>\\n<status>killed</status>\\n</task-notification>"}\n`,
      );
      symlinkSync(killedFile, killedLink);
      symlinkSync(liveFile, liveLink);

      const stoppedAt = (p: string) => {
        const ref = subagentParentOf(p, realpathSync);
        if (!ref) return null;
        return stoppedAtOf(readFileSync(ref.parent, "utf8"), ref.id);
      };

      const res = scanWorkers(
        {
          list: () => [killedLink, liveLink],
          mtime: () => startMs + 60_000,
          head: (p: string) => readFileSync(p, "utf8").split("\n")[0]!,
          tail: (p: string) => readFileSync(p, "utf8"),
          stoppedAt,
        },
        startMs + 5 * 60_000,
        ["stopped-task", "live-task"],
      );

      expect(res.has("stopped-task")).toBe(false);
      expect(res.has("live-task")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
