import { describe, expect, test } from "bun:test";
import { decideGovernor, type GovernorCandidate, type StoppedEntry } from "../src/governor";
import * as Pz from "../../daemon/the-pause.mjs";

const { ownerOf, whereOf, placesOf, movesOf, worktreesOf, withFolders } = Pz as any;

// 22 Dec 2026, 22:29 to 22:47 London: the review of the chat (Yura's place 4) stood frozen as «no task» for 18 minutes.
const REPO = "/home/claude/projects/the-crm";
const CHAT = "tommos-2-stage-1-sessions-and-the-workspace-chat";
const MARK = "a-tommos-letter-wears-its-mark";
const tasks = [
  { id: "the-portal-card", status: "done" },
  { id: "paper", status: "running", trees: ["/home/claude/projects/wt-paper-behind-a-link"] },
  { id: "invoice", status: "running", trees: ["wt-invoice-no-pdf"] },
  { id: "email", status: "running", trees: ["/home/claude/projects/wt-email-finds-its-deal"] },
  { id: CHAT, status: "new", trees: ["/home/claude/projects/front-workspace-chat"] },
  { id: "on-hold", status: "running", trees: ["/home/claude/projects/wt-on-hold"] },
  { id: MARK, status: "new", trees: ["/home/claude/projects/front-a-tommos-letter"] },
];
const words = { approved: tasks.map((t) => t.id), paused: ["on-hold"] };
const place = (ts: any[], w: any) => Object.fromEntries(placesOf({ tasks: ts, ...w }).map((x: any) => [x.t.id, x.i]));

describe("1. a task of the order stands at its place, whatever its status word is", () => {
  test("a «new» task that is worked keeps its place; a done one and one on Hold have none", () => {
    expect(place(tasks, words)).toEqual({ paper: 0, invoice: 1, email: 2, [CHAT]: 3, [MARK]: 4 });
  });
  test("task one is never frozen: the first task in work, and each one above it, stand at place 0", () => {
    const ts = [{ id: "a", status: "blocked" }, { id: "b", status: "new" }, { id: "c", status: "running" }, { id: "d", status: "running" }];
    expect(place(ts, { approved: ["a", "b", "c", "d"], paused: [] })).toEqual({ a: 0, b: 0, c: 0, d: 1 });
    expect(place([{ id: "a", status: "new" }, { id: "b", status: "new" }], { approved: ["a", "b"] })).toEqual({ a: 0, b: 1 });
  });
  test("an id the file of tasks does not hold is no place", () => {
    expect(place([{ id: "a", status: "new" }], { approved: ["gone", "a"] })).toEqual({ a: 0 });
  });
});

describe("2. a folder written as a bare name is that folder beside the repository", () => {
  const where = whereOf({ tasks, repoDir: REPO });
  test("«wt-invoice-no-pdf» owns the processes of its folder, and of no other", () => {
    expect(ownerOf({ cwd: "/home/claude/projects/wt-invoice-no-pdf/apps/crm", chain: [] }, where)).toBe("invoice");
    expect(ownerOf({ cwd: "/home/claude/projects/wt-invoice-no-pdf-2", chain: [] }, where)).toBe(null);
    expect(ownerOf({ cwd: "/tmp/wt-invoice-no-pdf", chain: [] }, where)).toBe(null);
  });
  test("a whole path stays as it is; an empty name owns nothing", () => {
    expect(withFolders([{ id: "a", trees: ["wt-a", "/x/b"], dirs: ["front-a/"] }, { id: "b" }], REPO))
      .toEqual([{ id: "a", trees: ["/home/claude/projects/wt-a", "/x/b"], dirs: ["/home/claude/projects/front-a/"] }, { id: "b" }]);
    expect(ownerOf({ cwd: "/home/claude/projects/x", chain: [] }, whereOf({ tasks: [{ id: "a", trees: [""] }], repoDir: REPO }))).toBe(null);
  });
});

describe("3. a review's reader whose parents are gone is known by the commit it reads", () => {
  const sha = "76ccc79c2c10eea1040c4cc72d9bbe90be8c948c", twice = "4a13a538ed5ba407734f07fb55d7cd658eded403";
  const wt = worktreesOf([
    `worktree ${REPO}\nHEAD ${twice}\nbranch refs/heads/main`,
    `worktree /home/claude/projects/front-a-tommos-letter\nHEAD ${sha}\nbranch refs/heads/front/a-tommos-letter-reads-as-one`,
    `worktree /home/claude/projects/wt-paper-behind-a-link\nHEAD ${twice}\ndetached`,
  ].join("\n\n") + "\n");
  const where = whereOf({ tasks, repoDir: REPO, worktrees: wt });
  const reader = (s: string) => ({ cwd: `/var/tmp/the-crm-review-before-push-claude/state/sandbox/review-${s}/review`, cwds: [], chain: ["claude -p Review this pull request."] });
  test("the worktrees are read with their branches and heads", () => {
    expect(wt.branches.get("front/a-tommos-letter-reads-as-one")).toBe("/home/claude/projects/front-a-tommos-letter");
    expect(wt.heads.get(sha)).toBe("/home/claude/projects/front-a-tommos-letter");
  });
  test("review-<sha> is the task of the worktree that stands on that commit", () => {
    expect(ownerOf(reader(sha), where)).toBe(MARK);
  });
  test("a commit two worktrees stand on, or none, names nobody", () => {
    expect(ownerOf(reader(twice), where)).toBe(null);
    expect(ownerOf(reader("0".repeat(40)), where)).toBe(null);
  });
  test("with its parents alive, their folder still says it", () => {
    expect(ownerOf({ ...reader("0".repeat(40)), cwds: ["/home/claude/projects/front-workspace-chat"] }, where)).toBe(CHAT);
  });
});

describe("4. a process frozen under «no-task» goes to its task when the task is known", () => {
  const order = ["paper", "invoice", CHAT];
  const no = { task: "no-task", pids: [445399, 455927, 7] };
  test("the task runs: it is thawed; the task stands frozen: it joins it; still nobody's: it stays", () => {
    const members = { "no-task": [{ pid: 445399, task: CHAT }, { pid: 455927, task: "invoice" }, { pid: 7, task: null }] };
    expect(movesOf({ stopped: [no, { task: "invoice", pids: [1] }], members, order })).toEqual([
      { pid: 445399, from: "no-task", to: CHAT, frozen: false },
      { pid: 455927, from: "no-task", to: "invoice", frozen: true },
    ]);
  });
  test("a process of a done task, or one already at its task, does not move", () => {
    const members = { "no-task": [{ pid: 1, task: "the-portal-card" }], invoice: [{ pid: 2, task: "invoice" }] };
    expect(movesOf({ stopped: [no, { task: "invoice", pids: [2] }], members, order })).toEqual([]);
  });
});

describe("5. the thaw goes by the order, highest first", () => {
  const NOW = 1_797_979_877_893; // 22:51:17 London
  const at = (hms: string) => Date.parse("2026-12-22T" + hms + "Z");
  // The moments of the freezes and the places of that night; every task is seen by its processes.
  const frozen: Array<[string, number, string, "cpu" | "order"]> = [
    ["english", 9, "22:45:22", "order"], ["invoice", 1, "22:46:22", "cpu"], [CHAT, 3, "22:47:42", "order"], ["email", 2, "22:48:47", "cpu"],
  ];
  const stopped = (left = frozen): StoppedEntry[] => left.map(([task, , since, why], n) => ({ task, title: task, since, pids: [n + 10], why }));
  const running: GovernorCandidate[] = frozen.map(([task_id, orderIndex], n) => ({ task_id, title: task_id, orderIndex, inTurn: orderIndex < 5, locked: false, cpuPct: 0, pids: [n + 10] }));
  const base = {
    now: NOW, busy1: 24, busy3: 44, busyNow: 24, load1: 4.09, cores: 8, ramAvailMb: 40_900, psiMemSome: 0, pressure: "ok" as const, running, stopped: stopped(),
    lastGlobalActionAt: at("22:48:47"), lastGlobalAction: "freeze" as const,
    lastTaskActionAt: Object.fromEntries(frozen.map(([id, , t]) => [id, at(t)])),
  };

  test("22:51:17: places 1, 2 and 3 were frozen less than 5 minutes ago; the first thaw is place 1, not the lowest", () => {
    const d = decideGovernor(base);
    expect(d).toMatchObject({ action: "unfreeze", task_id: "invoice" });
  });

  test("free cores: four frozen tasks are thawed in the order, the last one less than a minute after the first", () => {
    let left = [...frozen], last = base.lastGlobalActionAt, was: "freeze" | "unfreeze" = "freeze";
    const taskAt: Record<string, number> = { ...base.lastTaskActionAt }, seen: Array<[string, number]> = [];
    for (let now = NOW; left.length && now < NOW + 600_000; now += 5_000) {
      const d = decideGovernor({ ...base, now, stopped: stopped(left), lastGlobalActionAt: last, lastGlobalAction: was, lastTaskActionAt: taskAt });
      if (d.action !== "unfreeze") continue;
      seen.push([d.task_id, (now - NOW) / 1000]); left = left.filter(([id]) => id !== d.task_id); last = now; was = "unfreeze"; taskAt[d.task_id] = now;
    }
    expect(seen.map((x) => x[0])).toEqual(["invoice", "email", CHAT, "english"]);
    expect(seen.at(-1)![1]).toBeLessThan(60);
  });

  test("the quick next thaw waits when the last one has filled the cores", () => {
    const next = { ...base, stopped: stopped(frozen.slice(2)), lastGlobalAction: "unfreeze" as const, lastGlobalActionAt: NOW - 15_000 };
    expect(decideGovernor(next).action).toBe("unfreeze");
    expect(decideGovernor({ ...next, busyNow: 90 }).action).toBe("none");
  });

  test("while the higher one has to wait for free cores, a lower one back in turn does not go first", () => {
    // 72 %, not 65: since 24 Dec 2026 the first one comes back under 70 % when no other task works beside task one.
    expect(decideGovernor({ ...base, busy1: 72, busy3: 72, busyNow: 72 }).action).toBe("none");
  });

  test("no flapping: a thaw comes a minute after a freeze at the earliest, and a thawed task is not frozen again for 5 minutes", () => {
    expect(decideGovernor({ ...base, lastGlobalActionAt: NOW - 30_000 }).action).toBe("none");
    const hot = { ...base, busy1: 95, busy3: 90, busyNow: 95, load1: 12, stopped: [], running: running.slice(1, 2).map((r) => ({ ...r, cpuPct: 200 })), lastGlobalAction: "unfreeze" as const, lastGlobalActionAt: NOW - 120_000 };
    expect(decideGovernor({ ...hot, lastTaskActionAt: { invoice: NOW - 120_000 } }).action).toBe("none");
    expect(decideGovernor({ ...hot, lastTaskActionAt: { invoice: NOW - 301_000 } }).action).toBe("freeze");
  });

  test("a frozen task that became task one is thawed at any load", () => {
    const one = running.map((r) => (r.task_id === "invoice" ? { ...r, orderIndex: 0 } : r));
    expect(decideGovernor({ ...base, busy1: 95, busy3: 90, busyNow: 95, load1: 12, running: one })).toMatchObject({ action: "unfreeze", task_id: "invoice" });
  });
});
