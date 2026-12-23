import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideGovernor, freeOfThePause, overTheLimit, reviewsByTask, scanHeavyProcessesForTask, whomToPause, type StoppedEntry } from "../src/governor";
import { ownerOf, whereOf, worktreesOf } from "../../daemon/the-pause.mjs";
import { procOf, type P } from "./fixtures/a-proc";

// 23 Dec 2026, 17:50 and 18:00: the guard froze a review of review-before-push as «no task»; its worktree stood in no task of the plan.
// The processes here are invented: folders in the shape of /proc. No cgroup is touched.
const HOME = mkdtempSync(join(tmpdir(), "a-review-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
const REPO = "/home/u/projects/the-crm", TREE = "/home/u/projects/wt-chat-memory";
const SHA = "62ac166ffd8051ba23f4aa1fd2e8f719ed8994d9";
const R = "/var/tmp/the-crm-review-before-push-claude", BOX = `${R}/state/sandbox/review-${SHA}`;

const claude: P = { pid: 10, parent: 1, argv: ["claude"], cwd: REPO };
const shell: P = { pid: 20, parent: 10, argv: ["/bin/bash", "-c", "cd wt && scripts/review-before-push --text t.md > r.log; pnpm vitest run"], cwd: TREE };
const review: P = { pid: 21, parent: 20, argv: ["python3", "scripts/lib/the-review-before-a-push.py", "--text", "t.md"], cwd: TREE };
const inside: P[] = [
  { pid: 22, parent: 21, argv: ["bash", `${R}/gates/a098/bin/the-reading-of-a-commit`, BOX, "read"], cwd: BOX + "/review" },
  { pid: 23, parent: 22, argv: ["claude", "-p", "Review this pull request. (vitest, eslint)"], cwd: BOX + "/review" },
  { pid: 24, parent: 21, argv: ["node", "/w/vitest.mjs", "run", "sheet.test.ts"], cwd: TREE },
];
const other: P = { pid: 40, parent: 10, argv: ["node", "/w/vitest.mjs", "run", "b.test.ts"], cwd: TREE };
const all = [claude, shell, review, ...inside, other];

const worktrees = worktreesOf(`worktree ${REPO}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/main\n\nworktree ${TREE}\nHEAD ${SHA}\nbranch refs/heads/feat/chat-memory\n`);
const planOf = (trees: string[]) => whereOf({ tasks: [{ id: "chat", trees }], worktrees, repoDir: REPO });
const known = planOf([TREE]), unknown = planOf([]);
const look = (ps: P[], where: typeof known, inTurn: string[], over: boolean) => {
  const proc = procOf(HOME, ps), owner = (f: any) => ownerOf(f, where);
  const reviews = reviewsByTask(owner, proc);
  return { proc, reviews, pids: whomToPause(scanHeavyProcessesForTask(owner, proc), reviews, new Set(inTurn), over).map((p) => p.pid).sort() };
};

describe("a review of a task in the turn is never frozen", () => {
  test("the review, all it runs and the shell that waits for it go on; another run of the task is held", () => {
    expect(look(all, known, ["chat"], true).pids).toEqual([40]);
  });
  test("its task is the one of its worktree, and with its parents gone the one whose worktree stands on the commit it reads", () => {
    expect([...look(all, known, [], false).reviews].sort((a, b) => a[0] - b[0])).toEqual([20, 21, 22, 23, 24].map((pid) => [pid, "chat"]));
    const orphan = { ...inside[1]!, parent: 1 };
    expect([...look([orphan], known, [], false).reviews]).toEqual([[23, "chat"]]);
    expect(look([orphan], known, ["chat"], true).pids).toEqual([]);
  });
  test("a review of a task below the turn is held, as before", () => {
    expect(look(all, known, ["another"], false).pids).toEqual([20, 22, 23, 24, 40]);
  });
  test("a shell that runs heavy work of its own beside the review is held; after the review it is held too", () => {
    expect(look([...all, { ...other, pid: 41, parent: 20 }], known, ["chat"], true).pids).toEqual([20, 40, 41]);
    expect(look([claude, shell, { ...other, parent: 20 }], known, ["chat"], true).pids).toEqual([20, 40]);
  });
  test("one that stands in a pause already, its light processes too, goes out of it", () => {
    const { proc, reviews } = look(all.map((p) => (p === claude ? p : { ...p, group: "/app.slice/tommos-pause-no-task" })), known, ["chat"], true);
    const stopped: StoppedEntry[] = [{ task: "no-task", title: "x", since: "18:00", pids: [22, 23, 40], why: "order" }], out: number[] = [];
    freeOfThePause({ pids: reviews.keys(), stopped, proc, move: (pid) => { out.push(pid); return true; } });
    expect(out.sort()).toEqual([20, 21, 22, 23, 24]);
    expect(stopped[0]!.pids).toEqual([40]);
  });
});

describe("a review whose task is not found is held only when the box is over its limit", () => {
  const held = (busy3: number, pressure: "ok" | "cpu", ps = [claude, shell, review, ...inside]) => {
    const { pids } = look(ps, unknown, [], overTheLimit(busy3, pressure));
    const d = decideGovernor({
      now: 10_000_000, busy1: busy3, busy3, busyNow: busy3, load1: 9, cores: 8, ramAvailMb: 30_000, psiMemSome: 0, pressure,
      running: [{ task_id: "no-task", title: "x", orderIndex: 999, inTurn: false, locked: false, cpuPct: 200, pids }], stopped: [], lastGlobalActionAt: 0, lastTaskActionAt: {},
    });
    return d.action === "freeze" ? d.pids : [];
  };
  test("busy3 75% freezes other processes of no task, not the review; 80%, or the pressure of the CPU, holds the review too", () => {
    expect(held(77, "ok")).toEqual([]);
    expect(held(77, "ok", all)).toEqual([40]);
    expect(held(81, "ok")).toEqual([20, 22, 23, 24]);
    expect(held(77, "cpu")).toEqual([20, 22, 23, 24]);
  });
});
