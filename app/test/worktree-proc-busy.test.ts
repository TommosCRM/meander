import { describe, expect, test } from "bun:test";
import { busyReasons, worktreeProc } from "../../daemon/busy.mjs";

const DIR = "/home/claude/projects/wt/front-bid-guesses";
const OTHER = "/home/claude/projects/wt/other-task";

describe("worktreeProc & review-before-push busy detection", () => {
  test("detects review-before-push, the-fast-judges, and claude -p by cwd or cmdline path", () => {
    expect(
      worktreeProc([DIR], [{ cmd: "bash scripts/review-before-push", cwd: DIR }]),
    ).toEqual({ proc: "review-before-push", tree: "front-bid-guesses" });

    expect(
      worktreeProc([DIR], [{ cmd: "node scripts/the-fast-judges.mjs", cwd: `${DIR}/apps/web` }]),
    ).toEqual({ proc: "the-fast-judges", tree: "front-bid-guesses" });

    expect(
      worktreeProc([DIR], [{ cmd: `claude -p review ${DIR}/diff.patch`, cwd: "/tmp" }]),
    ).toEqual({ proc: "claude -p", tree: "front-bid-guesses" });
  });

  test("ignores processes in other worktrees and grep/ps/rg commands", () => {
    expect(
      worktreeProc([DIR], [{ cmd: "bash scripts/review-before-push", cwd: OTHER }]),
    ).toBeNull();

    expect(
      worktreeProc([DIR], [{ cmd: `grep review-before-push ${DIR}/README.md`, cwd: DIR }]),
    ).toBeNull();

    expect(
      worktreeProc([DIR], [{ cmd: `ps aux | grep the-fast-judges`, cwd: DIR }]),
    ).toBeNull();
  });

  test("busyReasons counts review-before-push in task worktree as kind 'review' busy reason", () => {
    const reasons = busyReasons({
      dirs: [DIR],
      workProcs: [{ cmd: "bash scripts/review-before-push", cwd: DIR }],
    });
    expect(reasons).toEqual([
      { kind: "review", text: "review-before-push in front-bid-guesses" },
    ]);

    expect(busyReasons({ dirs: [DIR], workProcs: [] })).toEqual([]);
  });
});
