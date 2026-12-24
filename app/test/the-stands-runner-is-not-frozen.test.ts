import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freeOfThePause, scanHeavyProcessesForTask, standRuns, type StoppedEntry } from "../src/governor";
import { procOf as aProcOf, type P } from "./fixtures/a-proc";

// TOM-29: the stand's runner runs `pnpm tool lib/stand/the-stands-own-runner.local.test.ts` (vitest);
// the guard must never freeze it or count it as heavy work.
const HOME = mkdtempSync(join(tmpdir(), "stands-runner-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
const APP = "/sys/app.slice";
const PASS = "/home/u/bin/tommos-the-stands-runner-pass";
const RUNNER = "/home/u/projects/the-stands-runner/scripts/the-stands-own-runner";

const procOf = (ps: P[]) => aProcOf(HOME, ps);
const heavy = (ps: P[]) => scanHeavyProcessesForTask(() => null, procOf(ps)).map((p) => p.pid).sort((a, b) => a - b);

const systemd: P = { pid: 10, parent: 1, argv: ["/usr/lib/systemd/systemd", "--user"] };
const other: P = { pid: 40, parent: 10, argv: ["node", "/w/vitest.mjs", "run", "b.test.ts"] };
const timerTree = (): P[] => [
  systemd,
  { pid: 20, parent: 10, argv: ["/bin/bash", PASS] },
  { pid: 21, parent: 20, argv: ["/bin/bash", PASS] },
  { pid: 22, parent: 21, argv: ["timeout", "1500", "scripts/the-stands-own-runner", "--stand", "northquay.tommos.ai", "--lanes", "1"] },
  { pid: 23, parent: 22, argv: ["node", "scripts/the-stands-own-runner", "--stand", "northquay.tommos.ai", "--lanes", "1"] },
  { pid: 24, parent: 23, argv: ["node", "/usr/bin/pnpm", "tool", "lib/stand/the-stands-own-runner.local.test.ts"] },
  { pid: 25, parent: 24, argv: ["sh", "-c", "vitest run lib/stand/the-stands-own-runner.local.test.ts"] },
  { pid: 26, parent: 25, argv: ["node", "/w/vitest.mjs", "run", "lib/stand/the-stands-own-runner.local.test.ts"] },
  { pid: 27, parent: 23, argv: ["claude", "-p", "Draft reply"] },
];

describe("the Meta stand's runner is not heavy and is never frozen", () => {
  test("a pass started by systemd, its nested runner, pnpm, vitest and model child are all exempt", () => {
    expect(heavy([...timerTree(), other])).toEqual([40]);
    expect([...standRuns(procOf(timerTree()))].sort((a, b) => a - b)).toEqual([20, 21, 22, 23, 24, 25, 26, 27]);
  });

  test("the-stands-own-runner run by hand (via node or directly) is exempt with its waiting shell and reader", () => {
    const ps: P[] = [
      systemd,
      { pid: 20, parent: 10, argv: ["/bin/bash", "-c", `${RUNNER} --stand northquay.tommos.ai 2>&1 | tee pass.log`] },
      { pid: 21, parent: 20, argv: ["node", RUNNER, "--stand", "northquay.tommos.ai"] },
      { pid: 22, parent: 21, argv: ["node", "/w/vitest.mjs", "run", "lib/stand/the-stands-own-runner.local.test.ts"] },
      { pid: 23, parent: 20, argv: ["tee", "pass.log"] },
      other,
    ];
    expect(heavy(ps)).toEqual([40]);
    expect([...standRuns(procOf(ps))].sort((a, b) => a - b)).toEqual([20, 21, 22, 23]);

    const direct: P[] = [
      systemd,
      { pid: 30, parent: 10, argv: [RUNNER, "--stand", "northquay.tommos.ai"] },
      { pid: 31, parent: 30, argv: ["node", "/w/vitest.mjs", "run", "lib/stand/the-stands-own-runner.local.test.ts"] },
    ];
    expect(heavy([...direct, other])).toEqual([40]);
  });

  test("a shell running heavy work beside the runner is held; only the runner tree is free", () => {
    const ps: P[] = [
      systemd,
      { pid: 20, parent: 10, argv: ["/bin/bash", "-c", `${RUNNER} --stand northquay.tommos.ai; pnpm vitest run b.test.ts`] },
      { pid: 21, parent: 20, argv: ["node", RUNNER, "--stand", "northquay.tommos.ai"] },
      { pid: 22, parent: 21, argv: ["node", "/w/vitest.mjs", "run", "lib/stand/the-stands-own-runner.local.test.ts"] },
      { pid: 40, parent: 20, argv: ["node", "/w/vitest.mjs", "run", "b.test.ts"] },
    ];
    expect(heavy(ps)).toEqual([20, 40]);
  });

  test("a command that only names the runner or runs its test file directly is still heavy", () => {
    const ps: P[] = [
      systemd,
      { pid: 20, parent: 10, argv: ["/bin/bash", "-c", "grep the-stands-own-runner log; pnpm vitest run lib/stand/the-stands-own-runner.test.ts"] },
      { pid: 21, parent: 20, argv: ["node", "/w/vitest.mjs", "run", "lib/stand/the-stands-own-runner.test.ts"] },
      { pid: 22, parent: 20, argv: ["node", "/w/vitest.mjs", "run", "lib/stand/the-stands-own-runner.local.test.ts"] },
    ];
    expect([...standRuns(procOf(ps))]).toEqual([]);
    expect(heavy(ps)).toEqual([20, 21, 22]);
  });

  test("a real process named tommos-the-stands-runner-pass is found and gone when it ends", async () => {
    const script = join(HOME, "tommos-the-stands-runner-pass");
    writeFileSync(script, "echo up; read x; true\n");
    const p = spawn("bash", ["-c", `bash ${script}; true`], { stdio: ["pipe", "pipe", "ignore"] });
    const gone = new Promise((r) => p.once("close", r));
    try {
      await new Promise((r) => p.stdout.once("data", r));
      const runs = standRuns();
      expect(runs.has(p.pid!)).toBe(true);
      expect(runs.has(process.pid)).toBe(false);
    } finally { p.stdin.end("\n"); await gone; }
    expect(standRuns().has(p.pid!)).toBe(false);
  });
});

describe("a stand runner that already stands in a pause goes out of it", () => {
  test("moves the paused runner tree out and leaves other paused work in place", () => {
    const ps = [...timerTree(), other].map((p) => (p.pid === 10 ? p : { ...p, group: `${APP}/tommos-pause-no-task` }));
    const proc = procOf(ps);
    const stopped: StoppedEntry[] = [{ task: "no-task", title: "Процессы без задачи", since: "01:07", pids: [25, 26, 40], why: "order" }];
    const moved: number[] = [];
    const freed = freeOfThePause({ pids: standRuns(proc), stopped, proc, move: (pid) => { moved.push(pid); return true; } });
    expect(moved.sort((a, b) => a - b)).toEqual([20, 21, 22, 23, 24, 25, 26, 27]);
    expect(stopped[0]!.pids).toEqual([40]);
    expect(freed.map((f) => [f.task, f.pids.length])).toEqual([["no-task", 8]]);
  });
});
