import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aCpuReader, decideGovernor, scanHeavyProcessesForTask, type GovernorCandidate, type StoppedEntry } from "../src/governor";
import { ownerOf } from "../../daemon/the-pause.mjs";
import { procOf } from "./fixtures/a-proc";

// 23 Dec 2026, 23:20 London: nine tasks stood paused, busy3 between 70 and 77 %, and only task one worked. About 70 % of the box is work
// the guard does not hold, so busy3 did not fall under 55 %, and places 2 and 3 stood since 23:15 and 22:45.
const NOW = 1_798_000_000_000, MIN = 60_000;
const row = (task_id: string, orderIndex: number, cpuPct = 0): GovernorCandidate => ({ task_id, title: task_id, orderIndex, inTurn: true, locked: false, cpuPct, pids: [orderIndex + 10] });
const stands = (task: string, place: number, why: "cpu" | "order" = "cpu"): StoppedEntry => ({ task, title: task, since: "23:15", pids: [place + 10], why });
const base = {
  now: NOW, busy1: 68, busy3: 68, busyNow: 68, load1: 9, cores: 8, ramAvailMb: 34_000, psiMemSome: 0, psiCpuSome: 20, pressure: "ok" as const,
  running: [row("one", 0, 200), row("two", 1), row("three", 2)], stopped: [stands("three", 2), stands("two", 1)],
  lastGlobalActionAt: NOW - 10 * MIN, lastGlobalAction: "freeze" as const, lastTaskActionAt: { two: NOW - 10 * MIN, three: NOW - 30 * MIN },
};

describe("the first stopped task comes back beside task one, before the CPU is under 55 %", () => {
  test("busy3 68 %, only task one works: place 2 comes back, place 3 does not", () => {
    const d = decideGovernor(base);
    expect(d).toMatchObject({ action: "unfreeze", task_id: "two" });
    expect((d as { reason: string }).reason).toBe("кроме первой задачи никто тяжёлый не работает (busy3=68%)");
  });
  test("place 2 works: place 3 stands", () => {
    expect(decideGovernor({ ...base, running: [row("one", 0, 200), row("two", 1, 120), row("three", 2)], stopped: [stands("three", 2)] }).action).toBe("none");
  });
  test("a heavy task beside task one, a lower one too: nobody comes back; one under half a core holds nobody", () => {
    expect(decideGovernor({ ...base, running: [...base.running, row("nine", 8, 50)] }).action).toBe("none");
    expect(decideGovernor({ ...base, running: [...base.running, row("nine", 8, 49)] }).action).toBe("unfreeze");
  });
  test("a frozen task's own last CPU, and a heavy process of no task, hold nobody; task one needs no row", () => {
    expect(decideGovernor({ ...base, running: [row("two", 1, 90), row("three", 2, 90), row("no-task", 999, 300)] })).toMatchObject({ action: "unfreeze", task_id: "two" });
  });
  test("busy3 or busy1 at 70 % or more: nobody", () => {
    for (const x of [{ busy3: 72 }, { busy1: 72 }, { busy3: 70 }, { busy1: 70 }]) expect(decideGovernor({ ...base, ...x }).action).toBe("none");
  });
  test("PSI of the CPU from 30, RAM under the floor or under pressure: nobody", () => {
    for (const x of [{ psiCpuSome: 35 }, { psiCpuSome: 30 }, { ramAvailMb: 9_000 }, { pressure: "ram" as const }, { pressure: "both" as const }]) expect(decideGovernor({ ...base, ...x }).action).toBe("none");
  });
  test("«cpu» that hangs on from 80 % down to 55 % does not close the rule: it is the raw PSI that does", () => {
    expect(decideGovernor({ ...base, pressure: "cpu" })).toMatchObject({ action: "unfreeze", task_id: "two" });
  });
  test("the processes of no task, and a task out of the order, do not come back by this rule", () => {
    expect(decideGovernor({ ...base, running: [row("one", 0, 200), row("no-task", 999)], stopped: [stands("no-task", 999, "cpu")] }).action).toBe("none");
    expect(decideGovernor({ ...base, running: [row("one", 0, 200)], stopped: [stands("gone", 5, "cpu")] }).action).toBe("none");
  });
  test("a full minute after the last move, never the quick step of 10 s", () => {
    expect(decideGovernor({ ...base, busyNow: 40, lastGlobalAction: "unfreeze", lastGlobalActionAt: NOW - 15_000 }).action).toBe("none");
  });

  test("a task whose review works holds the next one, though no pause holds a review", () => {
    expect(decideGovernor({ ...base, running: [...base.running, { ...row("nine", 8), restPct: 200 }] }).action).toBe("none");
  });
  test("a task between two of its commands, with no process at this look, holds the next one by its minute; it is not paused", () => {
    const between = { ...row("two", 1), pids: [], restPct: 120 };
    expect(decideGovernor({ ...base, running: [row("one", 0, 200), between, row("three", 2)], stopped: [stands("three", 2)] }).action).toBe("none");
    expect(decideGovernor({ ...base, busy1: 90, busy3: 90, running: [between], stopped: [] }).action).toBe("none");
  });
  test("not in the first minute of the guard, when its looks do not fill a minute yet", () => {
    expect(decideGovernor({ ...base, lastGlobalActionAt: 0, startedAt: NOW - 5_000 }).action).toBe("none");
    expect(decideGovernor({ ...base, lastGlobalActionAt: 0, startedAt: NOW - 60_000 }).action).toBe("unfreeze");
  });

  test("30 minutes at 68 %, each task that came back adds 15 %: no flapping", () => {
    let stopped = [...base.stopped], last = base.lastGlobalActionAt, was: "freeze" | "unfreeze" = "freeze";
    const at: Record<string, number> = { ...base.lastTaskActionAt }, hist: number[] = Array(90).fill(68), moves: Array<[string, string, number]> = [];
    const avg = (n: number) => hist.slice(-n).reduce((a, b) => a + b, 0) / n;
    for (let s = 0; s < 30 * 60; s += 1) {
      const works = ["two", "three"].filter((t) => !stopped.some((x) => x.task === t));
      if (s % 2 === 0) { hist.push(68 + 15 * works.length); hist.shift(); }
      if (s % 5) continue;
      const now = NOW + s * 1000;
      const d = decideGovernor({
        ...base, now, busy1: avg(30), busy3: avg(90), busyNow: avg(5), stopped, lastGlobalActionAt: last, lastGlobalAction: was, lastTaskActionAt: at,
        running: [row("one", 0, 200), row("two", 1, works.includes("two") ? 120 : 0), row("three", 2, works.includes("three") ? 120 : 0)],
      });
      if (d.action === "none") continue;
      stopped = d.action === "freeze" ? [...stopped, stands(d.task_id, 1)] : stopped.filter((x) => x.task !== d.task_id);
      moves.push([d.action, d.task_id, s]); last = now; was = d.action; at[d.task_id] = now;
    }
    expect(moves[0]).toEqual(["unfreeze", "two", 0]);
    expect(moves.some((m) => m[1] === "three")).toBe(false);
    // Each return works 5 minutes at least; so at most 5 pauses in the half hour.
    moves.forEach(([what, , s], n) => { if (what === "freeze") expect(s - moves[n - 1]![2]).toBeGreaterThanOrEqual(300); });
    expect(moves.filter((m) => m[0] === "freeze").length).toBeLessThanOrEqual(5);
  });
});

describe("the CPU of a task is the one of the last minute, not the average of its processes' lives", () => {
  const HOME = mkdtempSync(join(tmpdir(), "a-cpu-"));
  afterAll(() => rmSync(HOME, { recursive: true, force: true }));
  // /proc/<pid>/stat: the name may hold spaces and brackets; fields 14 and 15 are the ticks (100 a second), 16 and 17 those of its ended children, 22 is the start.
  const put = (pid: number, seconds: number, started: number, ofChildren = 0, parent = 1) => {
    mkdirSync(join(HOME, String(pid)), { recursive: true });
    writeFileSync(join(HOME, String(pid), "stat"), `${pid} (node (vitest 1)) S ${parent} 1 1 0 -1 0 0 0 0 0 ${Math.round(seconds * 60)} ${Math.round(seconds * 40)} ${Math.round(ofChildren * 100)} 0 20 0 7 0 ${started * 100} 0 0`);
  };
  const clock = (up: number) => writeFileSync(join(HOME, "uptime"), `${up} 0`);
  const of = (cpu: ReturnType<typeof aCpuReader>, ...pids: number[]) => Math.round(cpu(pids.map((pid) => ({ pid, of: "a" }))).get("a")?.all ?? 0);

  test("a process that stood for hours and works again is heavy at the next look; its life's average said 0 %", () => {
    const cpu = aCpuReader(HOME);
    clock(20_000); put(5, 20, 0); expect(of(cpu, 5)).toBe(0);
    clock(20_005); put(5, 30, 0); expect(of(cpu, 5)).toBe(67); // 10 s of CPU, over 15 s at least: one look alone does not say 200 %
    clock(20_010); put(5, 40, 0); expect(of(cpu, 5)).toBe(133);
    clock(20_020); put(5, 60, 0); expect(of(cpu, 5)).toBe(200);
  });
  test("a task stays heavy when its test workers change over: the CPU of one that ended counts for its minute", () => {
    const cpu = aCpuReader(HOME), seen: number[] = [];
    for (let s = 0; s < 120; s += 5) { // a new worker every 20 s, each works at 100 %
      const n = Math.floor(s / 20), pid = 100 + n;
      clock(3000 + s); put(pid, s % 20, 3000 + n * 20); seen.push(of(cpu, pid));
    }
    expect(Math.min(...seen.slice(4))).toBeGreaterThanOrEqual(65);
  });
  for (const [slots, life] of [[2, 2.1], [2, 1.3], [1, 3.3], [1, 4.7], [1, 28]] as const) test(`${slots} worker(s) of ${life} s a file, most of them between two looks: the parent brings what they used, once`, () => {
    const cpu = aCpuReader(HOME), seen: Array<{ all: number; live: number }> = [];
    for (let s = 0; s <= 150; s += 5) {
      const n = Math.floor(s / life + 1e-9), pids = [50];
      put(50, 0.08 * s, 4000, slots * n * life);
      for (let k = 0; k < slots; k++) { const pid = 1000 * (k + 1) + n; put(pid, s - n * life, 4000 + n * life, 0, 50); pids.push(pid); }
      clock(4000 + s); seen.push(cpu(pids.map((pid) => ({ pid, of: "a" }))).get("a")!);
    }
    const truth = 100 * slots + 8;
    for (const x of seen.slice(12)) for (const v of [x.all, x.live]) { expect(v).toBeGreaterThan(truth * 0.9); expect(v).toBeLessThan(truth * 1.1); }
  });
  for (const [slots, life] of [[2, 2.1], [2, 1.3], [1, 3.3]] as const) for (const gap of [8, 25]) test(`${slots} worker(s) of ${life} s: a second run ${gap} s after the first ended is not read light by what the first one used`, () => {
    const cpu = aCpuReader(HOME), seen: number[] = [];
    // The whole tree of the first run ends at 120 s; the one that started it is no process of the task.
    for (const [root, from, to] of [[60, 7000, 7120], [70, 7120 + gap, 7270 + gap]] as const) for (let up = from; up <= to; up += 5) {
      const s = up - from, n = Math.floor(s / life + 1e-9), pids = [root];
      put(root, 0, from, slots * n * life);
      for (let k = 0; k < slots; k++) { const pid = root * 1000 + 300 * k + n; put(pid, s - n * life, from + n * life, 0, root); pids.push(pid); }
      clock(up); const x = cpu(pids.map((pid) => ({ pid, of: "a" }))).get("a");
      if (root === 70 && s >= 20) seen.push(x!.all);
    }
    // The minute after the gap holds the quiet seconds of the gap too.
    expect(Math.min(...seen)).toBeGreaterThan(100 * slots * 0.5);
    expect(Math.min(...seen.slice(-12))).toBeGreaterThan(100 * slots * 0.9);
  });
  test("what an ended process of no living parent used is work of the minute, but no reason to pause the idle ones that are left", () => {
    const cpu = aCpuReader(HOME);
    for (let s = 0; s <= 20; s += 5) { clock(6000 + s); put(8, 2 * s, 6000); put(9, 0, 6000); cpu([{ pid: 8, of: "a" }, { pid: 9, of: "a" }]); }
    clock(6025); const x = cpu([{ pid: 9, of: "a" }]).get("a")!;
    expect(x.all).toBeGreaterThan(100); expect(x.live).toBe(0);
  });
  test("a quiet look between two heavy ones does not make it light; a minute with no work does", () => {
    const cpu = aCpuReader(HOME);
    for (let s = 0; s <= 30; s += 5) { clock(1000 + s); put(6, 2 * s, 0); of(cpu, 6); }
    clock(1035); expect(of(cpu, 6)).toBeGreaterThan(150);
    for (let s = 40; s <= 90; s += 5) { clock(1000 + s); of(cpu, 6); }
    clock(1095); expect(of(cpu, 6)).toBe(0);
  });
  test("a new process counts from its start; one that is gone counts nothing new; a number that went to another process starts anew", () => {
    const cpu = aCpuReader(HOME);
    clock(1980); of(cpu);
    clock(2000); put(7, 20, 1980); expect(of(cpu, 7, 404)).toBe(100);
    clock(2005); put(7, 1, 2002); expect(of(cpu, 7)).toBe(84); // 21 s of CPU in 25
  });
});

describe("a program belongs to a task by its folder or its parents, not by what its text names", () => {
  const BOX = mkdtempSync(join(tmpdir(), "a-peer-"));
  afterAll(() => rmSync(BOX, { recursive: true, force: true }));
  const SHA = "62ac166ffd8051ba23f4aa1fd2e8f719ed8994d9";
  const where = { tasks: [], dirs: { "/w/wt-ms": "ms", "/w/wt-r": "r" }, prs: { 3750: "subject" }, branches: {}, worktrees: new Map(), heads: new Map([[SHA, "/w/wt-r"]]) };
  const owner = (...chain: string[]) => ownerOf({ cwd: "/w/the-crm", cwds: ["/w/the-crm"], chain }, where);
  test("the reviewer's peer-ask that names a worktree, a commit or a PR is nobody's", () => {
    expect(owner("python3 /w/peer/peer-ask --to reviewer Read /w/wt-ms/apps/crm, run vitest there")).toBe(null);
    expect(owner(`/w/peer/peer-ask --to reviewer Read ${SHA}, review 3750`)).toBe(null);
    expect(owner("claude -p Review this pull request. scripts/merge 3750 waits for it", "bash -c peer-ask 'gh pr view 3750'")).toBe(null);
  });
  test("a peer-ask whose text names vitest is no heavy work, so no pause takes it as «no task»; the vitest beside it is", () => {
    const ps = [{ pid: 30, parent: 1, argv: ["python3", "/w/peer/peer-ask", "--to", "reviewer", "run vitest there"] }, { pid: 31, parent: 1, argv: ["node", "/w/vitest.mjs", "run"] }];
    expect(scanHeavyProcessesForTask(() => null, procOf(BOX, ps)).map((p) => p.pid)).toEqual([31]);
  });
  test("its folder and its parents' folders still say it", () => {
    expect(ownerOf({ cwd: "/w/wt-ms/apps", cwds: [], chain: [] }, where)).toBe("ms");
    expect(ownerOf({ cwd: "/tmp", cwds: ["/w/wt-ms"], chain: [] }, where)).toBe("ms");
    expect(ownerOf({ cwd: `/var/tmp/x/review-${SHA}/review`, cwds: [], chain: [] }, where)).toBe("r");
  });
  test("a script that is run for a PR is that PR's task", () => {
    for (const c of ["scripts/merge 3750", "bash /s/merge-with-the-lock.sh 3750 abc", "/bin/bash /s/arm-3750.sh", "gh pr merge 3750 --squash", "timeout 600 node scripts/gate.mjs #3750", "scripts/wait-for-deploy 3750", "bash -e scripts/merge 3750", "node --import tsx scripts/gate.ts 3750"]) expect(owner("vitest run", c)).toBe("subject");
  });
});
