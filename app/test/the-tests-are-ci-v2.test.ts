import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Record from "../../daemon/record.mjs";
import * as Busy from "../../daemon/busy.mjs";
import * as Steps from "../../daemon/steps.mjs";

// 23 Dec 2026, 20:24 London, Yura: «меандр точно актуален? первая задача висит целый день без движения». The window read the old gates'
// run «check» as the tests: #4157 stood «тесты красные» while its CI ran. The other half: semantic-review refused #4158, and the window
// read only the old «review», which had passed it. The suites below are GitHub's own answers of 20:26 London.
const { waitLine, holdsNag, movingOf, stillMarks } = Record as any;
const { gatesOf, busyReasons, busySaid } = Busy as any;
const { proveSteps } = Steps as any;

type Run = [name: string, status: string, conclusion: string | null, startedAt: string | null];
const suite = (status: string, ...runs: Run[]) => ({ status, checkRuns: { nodes: runs.map(([name, status, conclusion, startedAt]) => ({ name, status, conclusion, startedAt })) } });
const GREEN = () => [
  suite("QUEUED"),
  suite("QUEUED"),
  suite("COMPLETED", ["review","COMPLETED","SUCCESS","2026-12-23T20:11:04Z"], ["check","COMPLETED","FAILURE","2026-12-23T20:17:28Z"]),
  suite("COMPLETED", ["semantic-review","COMPLETED","SUCCESS","2026-12-23T20:08:59Z"]),
  suite("COMPLETED", ["gate-trigger","COMPLETED","SUCCESS","2026-12-23T20:06:52Z"], ["CI shard 3/3","COMPLETED","SUCCESS","2026-12-23T20:09:41Z"], ["CI shard 2/3","COMPLETED","SUCCESS","2026-12-23T20:09:03Z"], ["CI shard 1/3","COMPLETED","SUCCESS","2026-12-23T20:18:02Z"], ["Real Postgres 17 migration proof (UP -> PROOF -> DOWN -> UP)","COMPLETED","SKIPPED","2026-12-23T20:07:03Z"], ["Production Next.js build (merge_group / ci-v2-build)","COMPLETED","SKIPPED","2026-12-23T20:07:03Z"], ["CI v2 required verdict","COMPLETED","SUCCESS","2026-12-23T20:25:06Z"]),
  suite("COMPLETED", ["gate-trigger","COMPLETED","SKIPPED","2026-12-23T20:06:51Z"], ["CI shard ${{ matrix.shard }}/${{ (((needs.gate-trigger.outputs.full_suite == 'true') && 3) || 1) }}","COMPLETED","SKIPPED","2026-12-23T20:06:51Z"], ["Real Postgres 17 migration proof (UP -> PROOF -> DOWN -> UP)","COMPLETED","SKIPPED","2026-12-23T20:06:51Z"], ["Production Next.js build (merge_group / ci-v2-build)","COMPLETED","SKIPPED","2026-12-23T20:06:51Z"], ["CI v2 required verdict","COMPLETED","SKIPPED","2026-12-23T20:06:51Z"]),
  suite("COMPLETED", ["semantic-review","COMPLETED","SKIPPED","2026-12-23T20:06:58Z"]),
];
const REFUSED = () => [
  suite("QUEUED"),
  suite("QUEUED"),
  suite("IN_PROGRESS", ["review","COMPLETED","SUCCESS","2026-12-23T20:21:50Z"], ["check","IN_PROGRESS",null,"2026-12-23T20:23:34Z"]),
  suite("IN_PROGRESS", ["gate-trigger","COMPLETED","SUCCESS","2026-12-23T20:17:38Z"], ["CI shard 1/1","IN_PROGRESS",null,"2026-12-23T20:19:53Z"], ["Production Next.js build (merge_group / ci-v2-build)","COMPLETED","SKIPPED","2026-12-23T20:17:47Z"], ["Real Postgres 17 migration proof (UP -> PROOF -> DOWN -> UP)","COMPLETED","SKIPPED","2026-12-23T20:17:47Z"]),
  suite("COMPLETED", ["semantic-review","COMPLETED","FAILURE","2026-12-23T20:19:17Z"]),
  suite("COMPLETED", ["semantic-review","COMPLETED","SKIPPED","2026-12-23T20:17:39Z"]),
  suite("COMPLETED", ["gate-trigger","COMPLETED","SKIPPED","2026-12-23T20:17:39Z"], ["CI shard ${{ matrix.shard }}/${{ (((needs.gate-trigger.outputs.full_suite == 'true') && 3) || 1) }}","COMPLETED","SKIPPED","2026-12-23T20:17:39Z"], ["CI v2 required verdict","COMPLETED","SKIPPED","2026-12-23T20:17:39Z"], ["Real Postgres 17 migration proof (UP -> PROOF -> DOWN -> UP)","COMPLETED","SKIPPED","2026-12-23T20:17:39Z"], ["Production Next.js build (merge_group / ci-v2-build)","COMPLETED","SKIPPED","2026-12-23T20:17:49Z"]),
];
/** The suites with some runs changed: {name: [status, conclusion]}; null takes a run away. The suite of a run that waits or runs is open. */
const but = (suites: any[], change: Record<string, [string, string | null] | null>) => suites.map((s) => {
  // The suite a label started, where every run is skipped, stays as it was.
  if (s.checkRuns.nodes.every((r: any) => r.conclusion === "SKIPPED")) return s;
  const nodes = s.checkRuns.nodes.flatMap((r: any) => !(r.name in change) ? [r] : change[r.name] ? [{ ...r, status: change[r.name]![0], conclusion: change[r.name]![1] }] : []);
  return { status: nodes.some((r: any) => r.status !== "COMPLETED") ? "IN_PROGRESS" : s.status, checkRuns: { nodes } };
});
const VERDICT = "CI v2 required verdict";
/** #4157 as he saw it: the old «check» failed, two shards passed, the third ran, both reviews passed. */
const AT_2024 = () => but(GREEN(), { "CI shard 1/3": ["IN_PROGRESS", null], [VERDICT]: null });

const pr = (n: number, suites: any[], over = {}) => ({ n, state: "OPEN", draft: false, merged: false, live: false, lastAt: null, ...gatesOf(suites), ...over });
const own = (n: number) => [{ label: "#" + n + " на бою", pr: n, is: "live" }];
const ctx = { migrations: new Set(), ancestors: new Map(), mail: null };
/** What the window draws of a task whose step in hand is that PR: its line, and the marks of the step. */
const drawn = (p: any) => {
  const by = new Map([[p.n, p]]), { steps } = proveSteps({ own: own(p.n), by, ctx, sticky: new Set(), at: new Set(), status: "running" });
  const w = waitLine({ own: own(p.n), steps, by, builder: null, status: "running", open: [p], asks: [] });
  stillMarks(steps, movingOf({ builder: null, ps: [p] }), w.kind);
  return { line: w.line, red: steps[0].red, runs: steps[0].runs };
};

describe("the tests of a PR are CI v2, never the old gates' «check»", () => {
  it("#4157 at 20:24: the old «check» failed and the shards run: the tests run, and nothing is red", () => {
    const p = pr(4157, AT_2024());
    expect(p.check).toMatchObject({ status: "IN_PROGRESS", conclusion: null, passed: 2, of: 3 });
    expect(p.review.conclusion).toBe("SUCCESS");
    expect(drawn(p)).toEqual({ line: "Идут тесты #4157: прошли 2 из 3", red: false, runs: true });
    expect(holdsNag(drawn(p).line)).toBe(true);
    expect(busySaid(busyReasons({ ps: [p] }))).toBe("busy: PR #4157 in check (tests in_progress)");
  });
  it("a builder that waits for the checks of its own PR is not «Никто не работает»", () => {
    const p = pr(4157, AT_2024()), step = [{ label: "Сборка", by: "builder" }], began = Date.parse("2026-12-23T20:10:00Z");
    const workers = { task: "a", builder: null, front: null, open: [4157], seen: { "Сборка": { at: began } }, prs: [{ n: 4157, merged: false, lastAt: began - 14 * 60000 }] };
    const { steps } = proveSteps({ own: step, by: new Map([[4157, p]]), ctx, sticky: new Set(), at: new Set(), status: "running", workers });
    expect(steps[0].worker.why).toContain("стоит без нового коммита в PR задачи");
    const w = waitLine({ own: step, steps, by: new Map(), builder: null, status: "running", open: [p], asks: [] });
    expect(w).toEqual({ line: "Идут тесты #4157: прошли 2 из 3", kind: "gates" });
    stillMarks(steps, movingOf({ builder: null, ps: [p] }), w.kind);
    expect([steps[0].runs, steps[0].waits]).toEqual([true, false]);
  });
  it("a green head: the verdict makes it green, not the shards alone, and the red «check» changes nothing", () => {
    expect(drawn(pr(4157, GREEN()))).toEqual({ line: "Ждёт: слияние #4157", red: false, runs: false });
    expect(drawn(pr(4157, GREEN(), { inQueue: true })).line).toBe("Ждёт: очередь слияния, #4157");
    expect(busyReasons({ ps: [pr(4157, GREEN())] })).toEqual([]);
    expect(drawn(pr(4157, but(GREEN(), { [VERDICT]: ["QUEUED", null] }))).line).toBe("Идут тесты #4157: прошли 3 из 3");
  });
  it("a shard that failed is red at once, while another one still runs; so is a verdict that failed", () => {
    expect(drawn(pr(4157, but(AT_2024(), { "CI shard 2/3": ["COMPLETED", "FAILURE"] })))).toEqual({ line: "Ждёт: починка #4157 (проверка: упала, ревью: прошла)", red: true, runs: false });
    expect(gatesOf(but(GREEN(), { [VERDICT]: ["COMPLETED", "FAILURE"] })).check.conclusion).toBe("FAILURE");
  });
  it("a cancelled run is not red, though its verdict failed for it; a new run of the same head decides alone", () => {
    const cancelled = but(GREEN(), { "CI shard 1/3": ["COMPLETED", "CANCELLED"], [VERDICT]: ["COMPLETED", "FAILURE"] });
    expect(drawn(pr(4157, cancelled))).toEqual({ line: "Ждёт: гейты по #4157 (проверка: отменена, ревью: прошла)", red: false, runs: false });
    const again = (status: string, conclusion: string | null) => suite(status, ["gate-trigger", "COMPLETED", "SUCCESS", "2026-12-23T20:40:00Z"], ["CI shard 1/1", status, conclusion, "2026-12-23T20:41:00Z"], ...(conclusion ? [[VERDICT, status, conclusion, "2026-12-23T20:50:00Z"] as Run] : []));
    const failed = but(GREEN(), { "CI shard 1/3": ["COMPLETED", "FAILURE"], [VERDICT]: ["COMPLETED", "FAILURE"] });
    for (const before of [cancelled, failed]) for (const order of [(a: any[], b: any) => [...a, b], (a: any[], b: any) => [b, ...a]]) {
      expect(drawn(pr(4157, order(before, again("IN_PROGRESS", null)))).line).toBe("Идут тесты #4157: прошли 0 из 1");
      expect(drawn(pr(4157, order(before, again("COMPLETED", "SUCCESS")))).line).toBe("Ждёт: слияние #4157");
    }
  });
  it("tests that only wait for a machine are a wait", () => {
    const waits = but(AT_2024(), { "CI shard 1/3": ["QUEUED", null], "CI shard 2/3": ["QUEUED", null], "CI shard 3/3": ["QUEUED", null] });
    expect(drawn(pr(4157, waits)).line).toBe("Ждёт: гейты по #4157 (проверка: в очереди, ревью: прошла)");
  });
});

describe("the review of a PR is both reviews", () => {
  it("#4158: semantic-review refused it and the old «review» passed it: refused, and the step is red", () => {
    const p = pr(4158, REFUSED());
    expect(p.review.conclusion).toBe("FAILURE");
    expect(drawn(p)).toEqual({ line: "Ждёт: починка #4158 (проверка: идёт, ревью: отказало)", red: true, runs: false });
  });
  it("it passes only when both passed, and runs while one of them runs", () => {
    expect(gatesOf(but(GREEN(), { review: ["COMPLETED", "FAILURE"] })).review.conclusion).toBe("FAILURE");
    expect(gatesOf(but(GREEN(), { "semantic-review": null })).review.conclusion).toBe(null);
    expect(drawn(pr(4157, but(GREEN(), { "semantic-review": ["IN_PROGRESS", null] })))).toEqual({ line: "Идёт ревью #4157, тесты прошли", red: false, runs: true });
  });
});

// End to end: plan-live with a fake «gh» draws the two tasks of that evening.
const root = mkdtempSync(join(tmpdir(), "ci-v2-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
it("plan-live says the truth of both PRs", () => {
  const d = (n: string) => { const p = join(root, n); mkdirSync(p, { recursive: true }); return p; };
  const plan = d("plan"), state = d("state"), bin = d("bin"); d("t/s/tasks"); d("agents");
  writeFileSync(join(plan, "tasks.json"), JSON.stringify([4157, 4158].map((n) => ({ id: "t" + n, title: "t" + n, status: "running", prs: [n], steps: [] }))));
  writeFileSync(join(plan, "yuri.json"), JSON.stringify({ approved: ["t4157", "t4158"] }));
  writeFileSync(join(state, "cache.json"), JSON.stringify({ at: Date.now() + 600000, migrations: {}, anc: {} }));
  const of = (number: number, suites: any[]) => ({ number, state: "OPEN", isDraft: false, mergedAt: null, baseRefName: "main", commits: { nodes: [{ commit: { committedDate: "2026-12-23T19:56:07Z", messageHeadline: "x", checkSuites: { nodes: suites } } }] } });
  writeFileSync(join(bin, "gh"), "#!/usr/bin/env node\nif (process.argv[3] === 'graphql') process.stdout.write(" + JSON.stringify(JSON.stringify({ data: { repository: { p4157: of(4157, AT_2024()), p4158: of(4158, REFUSED()) } } })) + "); else process.stdout.write('[]');\n");
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(root, "config.json"), JSON.stringify({ planDir: plan, approvalsFile: "yuri.json", repo: "o/r", repoDir: root, taskOutputs: join(root, "t/s/tasks") + "/", stateDir: state, agentsDir: join(root, "agents") }));
  const r = Bun.spawnSync(["node", join(import.meta.dir, "../../daemon/plan-live.mjs")], { env: { ...process.env, PATH: bin + ":" + process.env.PATH, MEANDER_CONFIG: join(root, "config.json") }, stdin: "ignore" });
  const { t4157, t4158 } = JSON.parse(r.stdout.toString()).tasks;
  expect([t4157.line, t4157.waits, t4157.now.map((a: any) => a.text), t4157.moving, t4157.nag]).toEqual(["Идут тесты #4157: прошли 2 из 3", [], ["тесты #4157: прошли 2 из 3"], true, false]);
  expect([t4158.line, t4158.waits.map((a: any) => a.text)]).toEqual(["Ждёт: починка #4158 (проверка: идёт, ревью: отказало)", ["Ждёт: починка #4158 (проверка: идёт, ревью: отказало)", "#4158: смысловая проверка отказала"]]);
}, 60000);
