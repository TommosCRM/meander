import { afterAll, describe, expect, it } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Record from "../../daemon/record.mjs";
import * as Busy from "../../daemon/busy.mjs";

// 23 Dec 2026, 18:39 London, two defects of the record. (1) The front's builder got a new task by a message of its session at
// 18:38 and was still counted under the task of its brief of 13:05, so the hook refused the builder of the next task. (2) The line
// of the task of PR #4151 said «Никто не работает» while two CI shards of the PR waited or ran.
const { agentTasksOf, saidSince, scanWorkers, agentsSince, reopenWhy, waitLine, holdsNag } = Record as any;
const { gatesOf, busyReasons, busySaid } = Busy as any;

const HANDLE = "the-chats-drawer-has-a-handle", FOLD = "the-chat-folds-a-conversation-of-hours-ago", MEMORY = "the-chats-memory-stands-in-settings";
const PLAN = [HANDLE, FOLD, MEMORY];
const at = (hm: string) => "2026-12-23T" + hm + ":00.000Z", ms = (hm: string) => Date.parse(at(hm));
// The lines of a real transcript (Claude Code 2.1.355), with the texts made short.
const line = (o: object) => JSON.stringify(o) + "\n";
const brief = (task: string, hm = "13:05") => line({ parentUuid: null, isSidechain: true, agentId: "a505439a477280c76", type: "user", message: { role: "user", content: "task: " + task + "\nTree: /w/front-chat-handle, yours." }, timestamp: at(hm) });
const said = (text: string, hm: string, kind = "coordinator") => line({ parentUuid: "x", isSidechain: true, agentId: "a505439a477280c76", type: "user", message: { role: "user", content: "The coordinator sent a message while you were working:\n" + text }, isMeta: true, timestamp: at(hm), origin: { kind } });
const works = (hm: string) => line({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "REPL", input: {} }], stop_reason: "tool_use" }, timestamp: at(hm) });
const result = (text: string, hm: string) => line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: text }] }, timestamp: at(hm) });

const readOf = (text: string) => { const b = Buffer.from(text), asked: number[][] = []; return { size: b.length, asked, read: (from: number, n: number) => { asked.push([from, n]); return b.subarray(from, from + n); } }; };
const heard = (text: string) => { const f = readOf(text); return saidSince(f.read, f.size).said.map((w: any) => [w.ids.join(), w.at]); };

describe("the messages of a builder's session", () => {
  it("one that names a task is heard, with its hour; also when words follow the id on its line", () => {
    expect(heard(brief(HANDLE) + said("task: " + FOLD + "\nBuild it.", "17:15") + works("17:16") + said("task: " + MEMORY + ". The fold is in the gates' line; next piece.", "18:38"))).toEqual([[FOLD, ms("17:15")], [MEMORY, ms("18:38")]]);
    expect(agentTasksOf(brief(MEMORY + ". From the lead."))).toEqual([MEMORY]);
  });
  it("a task named in a file it read, in a tool's result, in a letter of another agent or in the middle of a sentence is not", () => {
    const quoted = said("task: " + MEMORY, "18:00");
    expect(heard(brief(HANDLE) + result("task: " + FOLD + "\n" + quoted, "17:20") + said("task: " + FOLD, "17:21", "peer") + said("task: " + FOLD, "17:22", "task-notification") + said("Look at task: " + FOLD + " when you can.", "17:23") + line({ type: "user", message: { role: "user", content: "task: " + FOLD }, origin: { kind: "peer" }, letter: { origin: { kind: "coordinator" } }, timestamp: at("17:23") }) + line({ type: "attachment", attachment: { type: "poll_events", origin: { kind: "coordinator" }, text: "\ntask: " + FOLD }, timestamp: at("17:24") }))).toEqual([]);
  });
  it("only the new bytes are read at the next look; a line that is not yet whole waits; a file made anew is read again", () => {
    const first = brief(HANDLE) + said("task: " + FOLD, "17:15"), next = said("task: " + MEMORY, "18:38");
    const a = readOf(first + next.slice(0, 90)), one = saidSince(a.read, a.size);
    expect(one.said.map((w: any) => w.ids.join())).toEqual([FOLD]);
    expect(one.to).toBe(Buffer.byteLength(first));
    const b = readOf(first + next), two = saidSince(b.read, b.size, one);
    expect(two.said.map((w: any) => w.ids.join())).toEqual([FOLD, MEMORY]);
    expect(b.asked[0]![0]).toBe(one.to);
    const c = readOf(first + next); saidSince(c.read, c.size, two);
    expect(c.asked).toEqual([]);
    expect(saidSince(readOf(brief(FOLD)).read, Buffer.byteLength(brief(FOLD)), two).said).toEqual([]);
  });
});

describe("whose builder it is", () => {
  const P = "/s-front/subagents/agent-a505439a477280c76.jsonl", NOW = ms("18:39");
  const fsOf = (text: string) => ({ list: () => [P], mtime: () => NOW - 5000, head: () => text.split("\n")[0], tail: () => text.slice(-8192), said: () => { const f = readOf(text); return saidSince(f.read, f.size, null, () => ["/w/front-memory-in-settings"]).said; } });
  const scan = (text: string, live = PLAN) => scanWorkers(fsOf(text), NOW, live, { known: PLAN, briefOf: () => ["/w/front-chat-handle"], kindOf: () => "front" });

  it("the last message that names a task gives it: not the task of the brief, since the hour of that message, in its folders", () => {
    const seen = scan(brief(HANDLE) + said("task: " + FOLD, "17:15") + said("task: " + MEMORY + ". Next piece.", "18:38") + works("18:39"));
    expect([...seen.keys()]).toEqual([MEMORY]);
    expect(seen.get(MEMORY).from).toBe(ms("18:38"));
    expect([...seen.get(MEMORY).dirs]).toEqual(["/w/front-memory-in-settings"]);
  });
  it("one more message about the same task moves no start; a message that names no task of the plan changes nothing", () => {
    const more = scan(brief(HANDLE) + said("task: " + HANDLE + ". Good.", "15:00") + said("task: the-handle. Its picture.", "15:10") + said("No task here.", "15:20") + works("18:39"));
    expect([...more].map(([id, o]: any) => [id, o.from])).toEqual([[HANDLE, ms("13:05")]]);
    expect(scan(brief(HANDLE) + said("task: " + MEMORY, "18:00") + said("task: " + MEMORY, "18:38") + works("18:39")).get(MEMORY).from).toBe(ms("18:00"));
  });
  it("a builder sent to a task that is closed works no other one", () => {
    expect([...scan(brief(HANDLE) + said("task: " + MEMORY, "18:38") + works("18:39"), [HANDLE, FOLD]).keys()]).toEqual([]);
  });
  it("a closed task is opened again by the builder that a message sent to it, not by one that went on to another task", () => {
    const done = (id: string, hm: string) => ({ id, status: "done", doneAt: at(hm) });
    const agents = agentsSince(fsOf(brief(HANDLE) + said("task: " + MEMORY, "18:38") + works("18:39")), ms("12:00"), [HANDLE, MEMORY], PLAN);
    expect(reopenWhy(done(HANDLE, "17:00"), { agents, prs: [] })).toBe(null);
    expect(reopenWhy(done(MEMORY, "18:30"), { agents, prs: [] })).toEqual({ by: "builder", at: ms("18:38") });
  });
});

// GitHub's answer for the head 160c43cf1 of #4151, 18:43 London (the suites of Vercel and Claude stay «QUEUED» with no run).
const run = (name: string, status: string, conclusion: string | null, startedAt: string | null) => ({ name, status, conclusion, startedAt });
const SUITES = () => [
  { status: "QUEUED", checkRuns: { nodes: [] as any[] } },
  { status: "QUEUED", checkRuns: { nodes: [run("check", "QUEUED", null, at("18:14")), run("review", "COMPLETED", "SUCCESS", at("18:19"))] } },
  { status: "COMPLETED", checkRuns: { nodes: [run("semantic-review", "COMPLETED", "SUCCESS", at("18:18"))] } },
  { status: "QUEUED", checkRuns: { nodes: [run("gate-trigger", "COMPLETED", "SUCCESS", at("18:14")), run("CI shard 1/3", "QUEUED", null, at("18:15")), run("CI shard 3/3", "COMPLETED", "SUCCESS", at("18:28")), run("CI shard 2/3", "IN_PROGRESS", null, at("18:40"))] } },
  { status: "COMPLETED", checkRuns: { nodes: [run("gate-trigger", "COMPLETED", "SKIPPED", at("18:14")), run("CI v2 required verdict", "COMPLETED", "SKIPPED", at("18:14"))] } },
  { status: "COMPLETED", checkRuns: { nodes: [run("semantic-review", "COMPLETED", "SKIPPED", at("18:14"))] } },
];
const pr = (suites: any[], over = {}) => ({ n: 4151, state: "OPEN", draft: false, merged: false, ...gatesOf(suites), ...over });
const ended = () => SUITES().map((s) => ({ status: "COMPLETED", checkRuns: { nodes: s.checkRuns.nodes.map((r: any) => ({ ...r, status: "COMPLETED", conclusion: r.conclusion ?? "SUCCESS" })) } }));

describe("a PR in check", () => {
  it("is in check while any of its required runs waits or runs, whichever it is", () => {
    expect(busySaid(busyReasons({ ps: [pr(SUITES())] }))).toBe("busy: PR #4151 in check (check queued, ci-v2 queued)");
    expect(busyReasons({ ps: [pr(ended())] })).toEqual([]);
    for (const name of ["check", "review", "semantic-review", "CI shard 2/3", "CI v2 required verdict"]) for (const status of ["QUEUED", "IN_PROGRESS", "WAITING", "PENDING"]) {
      const s = ended();
      // A run that waits may have no start yet: it is not older than the one that ended.
      s[1]!.checkRuns.nodes.push(run(name, status, null, null));
      expect([name, status, busyReasons({ ps: [pr(s)] }).length]).toEqual([name, status, 1]);
    }
  });
  it("is in check between its last shard and the verdict, while the suite of the CI is not complete; a suite with no run says nothing", () => {
    const s = ended(); s[0]!.status = "QUEUED";
    expect(busyReasons({ ps: [pr(s)] })).toEqual([]);
    s[3]!.status = "IN_PROGRESS";
    expect(busySaid(busyReasons({ ps: [pr(s)] }))).toBe("busy: PR #4151 in check (ci-v2 in_progress)");
  });

  const own = [{ label: "Фронт: картинка свёрнутой беседы", by: "front" }], WHY = "Никто не работает: нет сборщика фронта с «task: " + FOLD + "»";
  const lineOf = (p: any, over = {}) => waitLine({ own, steps: [{ done: false, worker: { why: WHY } }], by: new Map(), builder: null, status: "running", open: [p], asks: [], ...over });
  it("the task's line waits for its gates, not «Никто не работает», and it does not nag", () => {
    const w = lineOf(pr(SUITES()));
    expect(w).toEqual({ line: "Ждёт: гейты по #4151 (проверка: в очереди, ревью: прошла, CI: в очереди)", kind: "wait" });
    expect(holdsNag(w.line)).toBe(true);
    expect(lineOf(pr(ended(), { inQueue: true })).line).toBe("Ждёт: очередь слияния, #4151");
  });
  it("with its gates ended nobody works it, and the line says so; a builder seen comes first", () => {
    expect(lineOf(pr(ended())).line).toBe(WHY);
    expect(lineOf(pr(SUITES()), { builder: ms("18:38") }).kind).toBe("builder");
  });
});

// End to end: plan-live with a fake «gh», on the transcript and the answer of GitHub above.
const root = mkdtempSync(join(tmpdir(), "last-message-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
it("plan-live counts the builder under its new task and the PR in check, and reads only what is new", () => {
  const d = (n: string) => { const p = join(root, n); mkdirSync(p, { recursive: true }); return p; };
  const plan = d("plan"), state = d("state"), bin = d("bin"), agents = d("agents/sess/subagents"); d("t/s/tasks");
  const task = (id: string, o = {}) => ({ id, title: id, status: "running", prs: [], steps: [{ label: "Фронт: картинка", by: "front" }], ...o });
  writeFileSync(join(plan, "tasks.json"), JSON.stringify([task(HANDLE), task(FOLD, { prs: [4151] }), task(MEMORY)]));
  writeFileSync(join(plan, "yuri.json"), JSON.stringify({ approved: PLAN }));
  writeFileSync(join(state, "cache.json"), JSON.stringify({ at: Date.now() + 600000, migrations: {}, anc: {} }));
  writeFileSync(join(bin, "gh"), "#!/usr/bin/env node\nconst a = process.argv.slice(2);\nif (a[1] === 'graphql') process.stdout.write(" + JSON.stringify(JSON.stringify({ data: { repository: { p4151: { number: 4151, state: "OPEN", isDraft: false, mergedAt: null, baseRefName: "main", commits: { nodes: [{ commit: { committedDate: at("18:04"), messageHeadline: "x", checkSuites: { nodes: SUITES() } } }] } } } } })) + "); else process.stdout.write('[]');\n");
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(root, "config.json"), JSON.stringify({ planDir: plan, approvalsFile: "yuri.json", repo: "o/r", repoDir: root, taskOutputs: join(root, "t/s/tasks") + "/", stateDir: state, agentsDir: join(root, "agents") }));
  const file = join(agents, "agent-a505439a477280c76.jsonl"), look = () => {
    const r = Bun.spawnSync(["node", join(import.meta.dir, "../../daemon/plan-live.mjs")], { env: { ...process.env, PATH: bin + ":" + process.env.PATH, MEANDER_CONFIG: join(root, "config.json") }, stdin: "ignore" });
    return JSON.parse(r.stdout.toString());
  };
  writeFileSync(file, brief(HANDLE) + works("18:37"));
  const kinds = (o: any) => PLAN.map((id) => o.busy[id].map((r: any) => r.kind).join());
  expect(kinds(look())).toEqual(["builder", "gates", ""]);
  appendFileSync(file, said("task: " + MEMORY + ". Next piece.", "18:38") + works("18:39"));
  const out = look();
  expect(kinds(out)).toEqual(["", "gates", "builder"]);
  expect(out.busy[MEMORY][0].text).toBe("builder a505439a… since 18:38");
  expect(out.tasks[FOLD].line).toStartWith("Ждёт: гейты по #4151");
  expect(out.tasks[FOLD].nag).toBe(false);
  const kept = JSON.parse(readFileSync(join(state, "said.json"), "utf8"));
  expect(Object.values(kept).map((k: any) => k.to)).toEqual([readFileSync(file).length]);
}, 60000);
