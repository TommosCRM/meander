import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideGovernor, holdTheBox, walksWithATurn } from "../src/governor";

// 23 Dec 2026: the guard froze a walk of the screens. Its child «flock» kept the turn, and every other walk waited 20 minutes and failed.
// The processes here are invented: folders in the shape of /proc. No cgroup is touched.
const HOME = mkdtempSync(join(tmpdir(), "a-walk-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
const TURN = "/home/u/.cache/the-crm/the-walk-of-the-screens.lock";

type P = { pid: number; parent: number; comm?: string; cmd: string; files?: string[] };
let n = 0;
function procOf(ps: P[]): string {
  const root = join(HOME, `proc-${n++}`);
  for (const p of ps) {
    const d = join(root, String(p.pid));
    mkdirSync(join(d, "fd"), { recursive: true });
    writeFileSync(join(d, "cmdline"), p.cmd.replaceAll(" ", "\0") + "\0");
    writeFileSync(join(d, "comm"), (p.comm ?? "node") + "\n");
    writeFileSync(join(d, "status"), `Name:\t${p.comm ?? "node"}\nPPid:\t${p.parent}\nUid:\t1000\t1000\t1000\t1000\n`);
    symlinkSync("/w/wt-a", join(d, "cwd"));
    ["/dev/null", ...(p.files ?? [])].forEach((f, i) => symlinkSync(f, join(d, "fd", String(i))));
  }
  return root;
}

// One «claude» runs every builder. 20: the vitest of a walk, 21: its worker, the walk itself; 22: the walk's browser; 30 and 31: its turn.
const box = (turn: string | null): P[] => [
  { pid: 10, parent: 1, comm: "claude", cmd: "claude" },
  { pid: 20, parent: 10, cmd: "node vitest.mjs run every-button-is-one-line.local.test.ts" },
  { pid: 21, parent: 20, cmd: "node (vitest 1)" },
  { pid: 22, parent: 21, comm: "chrome", cmd: "/home/u/.cache/ms-playwright/chrome --headless" },
  ...(turn ? [
    { pid: 30, parent: 21, comm: "flock", cmd: `flock -w 1200 ${turn} sh -c cat`, files: [turn] },
    { pid: 31, parent: 30, comm: "cat", cmd: "cat", files: [turn] },
  ] : []),
  { pid: 40, parent: 10, cmd: "node vitest.mjs run another.test.ts" },
];
const heavy = (...chains: number[][]) => chains.map((pids) => ({ pid: pids[0]!, pids }));
const WALK = heavy([20, 10], [21, 20, 10], [22, 21, 20, 10]);
const OTHER = heavy([40, 10]);

const decide = (ps: typeof WALK, proc: string) => decideGovernor({
  now: 10_000_000, busy1: 95, busy3: 90, busyNow: 95, load1: 9, cores: 8, ramAvailMb: 30_000, psiMemSome: 0, pressure: "cpu",
  running: [{ task_id: "low", title: "Low", orderIndex: 3, inTurn: false, locked: holdTheBox(ps, walksWithATurn(proc), proc), cpuPct: 200, pids: ps.map((p) => p.pid) }],
  stopped: [], lastGlobalActionAt: 0, lastTaskActionAt: {},
}).action;

describe("a walk of the screens with the turn is not frozen", () => {
  test("a child that holds the turn keeps its walk out of the freeze; without the lock the same processes are frozen", () => {
    expect(decide(WALK, procOf(box(TURN)))).toBe("none");
    expect(decide(WALK, procOf(box(null)))).toBe("freeze");
    expect(decide(WALK, procOf(box("/home/u/.cache/the-crm/another.lock")))).toBe("freeze");
  });
  test("the walk, its browser and the vitest it runs under each go on: a stop of one stalls the walk", () => {
    const proc = procOf(box(TURN));
    for (const p of WALK) expect([p.pid, holdTheBox([p], walksWithATurn(proc), proc)]).toEqual([p.pid, true]);
  });
  test("another task's run under the same «claude» is frozen while the walk goes on", () => {
    expect(decide(OTHER, procOf(box(TURN)))).toBe("freeze");
  });
  test("a process that holds a lock of the box itself, or whose parent does, is still never frozen", () => {
    const proc = procOf([
      { pid: 50, parent: 1, comm: "bash", cmd: "bash scripts/gate", files: ["/home/u/.cache/the-crm/the-full-gate.lock"] },
      { pid: 51, parent: 50, cmd: "node vitest.mjs run" },
    ]);
    expect(decide(heavy([51, 50]), proc)).toBe("none");
  });
  test("a real «flock», started the way a walk starts it, names this process as the walk; it is gone when the turn is given back", async () => {
    const lock = join(HOME, "the-walk-of-the-screens.lock");
    const held = spawn("flock", ["-w", "5", lock, "sh", "-c", "echo mine; exec cat >/dev/null"], { stdio: ["pipe", "pipe", "ignore"], detached: true });
    const gone = new Promise((r) => held.once("close", r));
    try {
      await new Promise((r) => held.stdout.once("data", r));
      expect(walksWithATurn().map((w) => w[0])).toContain(process.pid);
    } finally { held.stdin.end(); await gone; }
    expect(walksWithATurn().map((w) => w[0])).not.toContain(process.pid);
  });
});
