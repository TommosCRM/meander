import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aMover, freeOfThePause, oracleRuns, scanHeavyProcessesForTask, wentBack, type StoppedEntry } from "../src/governor";
import { procOf as aProcOf, type P } from "./fixtures/a-proc";

// 23 Dec 2026, 17:51: the guard froze an «oracle-run» of the paused task casa-al1 at its question for a slot; it kept its lock for 16 minutes.
// The processes here are invented: folders in the shape of /proc. No cgroup is touched.
const HOME = mkdtempSync(join(tmpdir(), "oracle-run-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));
const APP = "/sys/app.slice";
const RUN = "/home/u/agents/scripts/oracle-run";

const procOf = (ps: P[]) => aProcOf(HOME, ps);
const heavy = (ps: P[]) => scanHeavyProcessesForTask(() => "casa", procOf(ps)).map((p) => p.pid).sort((a, b) => a - b);

// One «claude» runs every builder. 20: the shell of the tool call; 21: the wrapper; 22: a subshell of it; 25: the reader of its output.
const claude: P = { pid: 10, parent: 1, argv: ["claude"] };
const other: P = { pid: 40, parent: 10, argv: ["node", "/w/vitest.mjs", "run", "b.test.ts"] };
const started = (mode = "vitest"): P[] => [
  claude,
  { pid: 20, parent: 10, argv: ["/bin/bash", "-c", `cd /w && ${RUN} ${mode} a.test.ts 2>&1 | grep -v vitest; tsc; pnpm vitest run c`] },
  { pid: 21, parent: 20, argv: ["bash", RUN, mode, "a.test.ts"] },
  { pid: 25, parent: 20, argv: ["grep", "-v", "vitest"] },
];
const subshell: P = { pid: 22, parent: 21, argv: ["bash", RUN, "vitest", "a.test.ts"] };
const ssh: P = { pid: 23, parent: 21, argv: ["ssh", "-i", "k", "ubuntu@oracle", "flock l bash -lc 'pnpm exec vitest run a.test.ts'"] };
const rsync: P[] = [
  { pid: 23, parent: 21, argv: ["rsync", "-az", "/w/wt-vitest-a/", "ubuntu@oracle:/w-1/"] },
  { pid: 24, parent: 23, argv: ["ssh", "-i", "k", "ubuntu@oracle", "rsync", "--server", "/w/wt-vitest-a"] },
];
const localVitest: P[] = [
  { ...subshell },
  { pid: 23, parent: 22, argv: ["node", "/usr/bin/pnpm", "--filter", "crm", "exec", "vitest", "run", "a.test.ts"] },
  { pid: 24, parent: 23, argv: ["node", "/w/vitest.mjs", "run", "a.test.ts"] },
];

describe("a run that oracle-run sends away is not heavy here", () => {
  test("while it asks for a slot, sends the files and waits for ssh: the wrapper, its children, its shell and the reader of its output are free", () => {
    const cli: P = { pid: 23, parent: 22, argv: ["python3", "/s/meander-cli", "slot", "acquire", "--kind", "vitest"] };
    expect(heavy([...started(), subshell, other])).toEqual([40]);
    expect(heavy([...started(), subshell, cli, other])).toEqual([40]);
    expect(heavy([...started(), ...rsync, other])).toEqual([40]);
    expect(heavy([...started(), ssh, other])).toEqual([40]);
  });
  test("a fall back to this box is heavy with its wrapper and its shell, as before", () => {
    expect(heavy([...started(), ...localVitest])).toEqual([20, 21, 22, 23, 24, 25]);
    const tsc: P[] = [
      { pid: 22, parent: 21, argv: ["bash", RUN, "typecheck"] },
      { pid: 23, parent: 22, argv: ["node", "/usr/bin/pnpm", "typecheck"] },
      { pid: 24, parent: 23, argv: ["sh", "-c", "node ../typescript/bin/tsc --noEmit"] },
    ];
    expect(heavy([...started("typecheck"), ...tsc])).toContain(24);
    expect([...oracleRuns(procOf([...started("typecheck"), ...tsc]))]).toEqual([]);
  });
  test("a shell that runs heavy work of its own beside the wrapper does not only wait: it is heavy, the wrapper is not", () => {
    expect(heavy([...started(), ssh, { ...other, parent: 20 }])).toEqual([20, 40]);
  });
  test("two wrappers under one shell: both sent away leave it free, one that fell back does not", () => {
    const two: P = { pid: 31, parent: 20, argv: ["bash", RUN, "typecheck"] };
    expect(heavy([...started(), ssh, two])).toEqual([]);
    expect(heavy([...started(), ssh, two, { pid: 32, parent: 31, argv: ["sh", "-c", "tsc --noEmit"] }])).toEqual([20, 32]);
  });
  test("a command that only names oracle-run is no wrapper", () => {
    const shell = started()[1]!;
    expect(heavy([claude, shell, { ...other, parent: 20 }])).toEqual([20, 40]);
    expect(heavy([claude, shell])).toEqual([20]);
  });
  test("a real process: a script named oracle-run and its shell are found, and are gone when it ends", async () => {
    const script = join(HOME, "oracle-run");
    writeFileSync(script, "echo up; read x; true\n");
    const p = spawn("bash", ["-c", `bash ${script} typecheck; true`], { stdio: ["pipe", "pipe", "ignore"] });
    const gone = new Promise((r) => p.once("close", r));
    try {
      await new Promise((r) => p.stdout.once("data", r));
      const runs = oracleRuns();
      expect(runs.has(p.pid!)).toBe(true);
      expect(runs.has(process.pid)).toBe(false);
    } finally { p.stdin.end("\n"); await gone; }
    expect(oracleRuns().has(p.pid!)).toBe(false);
  });
});

describe("a wrapper that already stands in a pause goes out of it", () => {
  const paused = (ps: P[], task = "casa") => ps.map((p) => (p.pid === 10 ? p : { ...p, group: `${APP}/tommos-pause-${task}` }));
  const free = (ps: P[], stopped: StoppedEntry[], can = true) => {
    const proc = procOf(ps), out: number[] = [];
    const freed = freeOfThePause({ pids: oracleRuns(proc), stopped, proc, move: (pid) => { if (can) out.push(pid); return can; } });
    return { out: out.sort((a, b) => a - b), freed };
  };
  const entry = (pids: number[]): StoppedEntry[] => [{ task: "casa", title: "Casa", since: "17:51", pids, why: "order" }];

  test("only the wrapper, its children, its shell and its reader go out; the other run of the task stays", () => {
    const stopped = entry([20, 21, 22, 40]);
    const r = free(paused([...started(), subshell, other]), stopped);
    expect(r.out).toEqual([20, 21, 22, 25]);
    expect(stopped[0]!.pids).toEqual([40]);
    expect(r.freed.map((f) => [f.task, f.pids.length])).toEqual([["casa", 4]]);
  });
  test("one that fell back to this box stays in the pause", () => {
    const stopped = entry([20, 21, 22, 23, 24]);
    expect(free(paused([...started(), ...localVitest]), stopped).out).toEqual([]);
    expect(stopped[0]!.pids).toEqual([20, 21, 22, 23, 24]);
  });
  test("one born in the group of an earlier pause goes out before the next freeze, and says nothing", () => {
    const r = free(paused([...started(), ssh]), []);
    expect(r).toEqual({ out: [20, 21, 23, 25], freed: [] });
  });
  test("one that stands in no pause is not moved; one that could not be moved stays in the list of the pause", () => {
    expect(free([...started(), ssh], entry([40])).out).toEqual([]);
    const stopped = entry([20, 21, 22]);
    expect(free(paused([...started(), subshell]), stopped, false)).toEqual({ out: [], freed: [] });
    expect(stopped[0]!.pids).toEqual([20, 21, 22]);
  });
});

describe("what the guard moves, it says", () => {
  test("a move that failed is said once with its reason, and again after one that worked; a process that ended is no failure", () => {
    const said: string[] = [], move = aMover((s) => said.push(s));
    const good = join(HOME, "tommos-oracle-run"), bad = join(HOME, "a-file", "tommos-pause-casa");
    writeFileSync(join(HOME, "a-file"), "");
    expect(move(good, 21)).toBe(true);
    expect(readFileSync(join(good, "cgroup.procs"), "utf8")).toBe("21");
    expect([move(bad, 21), move(bad, 21)]).toEqual([false, false]);
    expect(said).toEqual(["процесс 21 не перенесён в «tommos-pause-casa»: ENOTDIR"]);
    move(good, 21); move(bad, 21);
    expect(said.length).toBe(2);
    const gone = aMover((s) => said.push(s), () => { throw Object.assign(new Error("x"), { code: "ESRCH" }); });
    expect([gone(good, 22), said.length]).toEqual([false, 2]);
  });
  // 23 Dec 2026, 18:07: the guard freed the wrapper, it fell back to this box, the next look froze it again, and no line said so.
  test("a wrapper that was freed, fell back and went into the pause again is named; one still on its way is kept in mind", () => {
    const freed = new Set([20, 21, 60, 70]);
    expect(wentBack(freed, [20, 21, 23], new Set([60]))).toEqual([20, 21]);
    expect([...freed]).toEqual([60]);
  });
});
