/**
 * Busy is counted from the record, never written; Hold by itself (Yura, 17 Dec 2026: the hand «full» was false minutes later
 * four times and held another session's builder; 16 Dec: a task that waits for something outside us stands in Hold).
 * The plan here is invented.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { busyReasons, busySaid, peerWait, readPeerMail, stoppedAtOf } from "../../daemon/busy.mjs";
import { holdMoves, waitOfTask, theApprovalsAfter } from "../../daemon/hold.mjs";
import { scanWorkers } from "../../daemon/record.mjs";
import { mayABuilderStart, theTurn } from "../../daemon/the-turn.mjs";

const NOW = Date.parse("2026-12-17T17:10:00Z");
const ago = (min: number) => NOW - min * 60000;
const iso = (ms: number) => new Date(ms).toISOString();
type Task = Record<string, unknown>;
const t = (id: string, more: Task = {}): Task => ({ id, title: id, status: "running", steps: [], ...more });
const plan = (tasks: Task[], more: Record<string, unknown> = {}) => ({ approved: tasks.map((x) => x.id as string), paused: [] as string[], tasks, now: NOW, load: 0, cores: 8, busy: {}, ...more });
const root = mkdtempSync(join(tmpdir(), "busy-and-hold-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// A transcript of a builder: its brief names the task; its last spoken line is a tool call (its tests run).
const head = (task: string, at: number) => JSON.stringify({ timestamp: iso(at), message: { content: "task: " + task + "\nbuild" } });
const toolCall = JSON.stringify({ type: "assistant", message: { stop_reason: "tool_use" } });
const endTurn = JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn" } });
const fakeFs = (files: Record<string, { head: string; tail: string; mtime: number }>, stopped: Record<string, number> = {}) => ({
  list: () => Object.keys(files), mtime: (p: string) => files[p].mtime, head: (p: string) => files[p].head, tail: (p: string) => files[p].tail,
  stoppedAt: (p: string) => stopped[p] ?? null,
});
const busyOf = (fs: ReturnType<typeof fakeFs>, ids: string[]) => {
  const seen = scanWorkers(fs, NOW, ids);
  return Object.fromEntries(ids.map((id) => [id, busyReasons({ builder: seen.get(id) ?? null })]));
};

describe("busy is counted from the record", () => {
  it("a live builder of the task makes it busy, and the refusal names the builder and its start", () => {
    const fs = fakeFs({ "/s/subagents/agent-a1b2c3d4e5f6a7b8c.jsonl": { head: head("top", ago(6)), tail: toolCall, mtime: ago(5) } });
    const busy = busyOf(fs, ["top", "lower"]);
    expect(busy.top.map((r: any) => r.kind)).toEqual(["builder"]);
    expect(busySaid(busy.top)).toMatch(/^busy: builder a1b2c3d4… since \d\d:\d\d$/);
    // 17 Dec 23:05 + 18 Dec 07:42: while cores are busy (>= 50%), one builder alone opens no turn below it; when free (< 50%), it opens.
    const below = mayABuilderStart({ ...plan([t("top"), t("lower")]), load: 4.5, busy, task: "lower" });
    expect(below.ok).toBe(false);
    expect(below.why).toContain("one builder opens no turn below it");
    expect(mayABuilderStart({ ...plan([t("top"), t("lower")]), load: 0, busy, task: "lower" })).toEqual({ ok: true });
    expect(mayABuilderStart({ ...plan([t("top"), t("lower")]), busy, task: "top" })).toEqual({ ok: true });
  });

  it("an open PR of the task whose gates run makes it busy; a deploy of its merged PR in progress too; a merge job armed for its PR too", () => {
    const inCheck = busyReasons({ ps: [{ n: 3751, state: "OPEN", draft: false, check: { status: "IN_PROGRESS" }, review: { status: "QUEUED" } }] });
    expect(busySaid(inCheck)).toContain("PR #3751 in check");
    const merged = iso(ago(2));
    const deploying = busyReasons({ ps: [{ n: 3760, state: "MERGED", merged: true, live: false, mergedAt: merged }], deploys: [{ status: "in_progress", createdAt: iso(ago(1)) }] });
    expect(busySaid(deploying)).toContain("deploy of #3760");
    const armed = busyReasons({ ps: [{ n: 3755, state: "OPEN", draft: false, check: { status: "COMPLETED", conclusion: "SUCCESS" } }], procs: ["bash /home/x/after-3757-apply-then-merge-3755.sh"] });
    expect(busySaid(armed)).toContain("merge job of #3755");
    expect(mayABuilderStart({ ...plan([t("top"), t("lower")]), busy: { top: inCheck }, task: "lower" })).toEqual({ ok: true });
  });

  it("a PR whose gates ended, a draft, a deploy that ended or began before the merge, a job of another PR: not busy", () => {
    expect(busyReasons({ ps: [{ n: 1, state: "OPEN", draft: false, check: { status: "COMPLETED", conclusion: "FAILURE" }, review: null }] })).toEqual([]);
    expect(busyReasons({ ps: [{ n: 2, state: "OPEN", draft: true, check: { status: "IN_PROGRESS" } }] })).toEqual([]);
    expect(busyReasons({ ps: [{ n: 3, merged: true, live: false, mergedAt: iso(ago(30)) }], deploys: [{ status: "completed", createdAt: iso(ago(29)) }] })).toEqual([]);
    expect(busyReasons({ ps: [{ n: 4, merged: true, live: false, mergedAt: iso(ago(30)) }], deploys: [{ status: "in_progress", createdAt: iso(ago(40)) }] })).toEqual([]);
    expect(busyReasons({ ps: [{ n: 3755, state: "OPEN" }], procs: ["bash arm-37550-merge.sh", "vitest run 3755"] })).toEqual([]);
  });

  it("is not busy the minute the builder ends: its turn ended, or its session recorded that it stopped", () => {
    const ended = fakeFs({ "/s/subagents/agent-a1.jsonl": { head: head("top", ago(6)), tail: endTurn, mtime: ago(1) } });
    expect(busyOf(ended, ["top"]).top).toEqual([]);
    // 17 Dec: a builder stopped by TaskStop leaves a tool call as its last line; its session's notification says «killed».
    const p = "/s/subagents/agent-a2.jsonl";
    const stopped = fakeFs({ [p]: { head: head("top", ago(6)), tail: toolCall, mtime: ago(2) } }, { [p]: ago(1) });
    expect(busyOf(stopped, ["top"]).top).toEqual([]);
    // Resumed after its stop, it writes again: busy again.
    const resumed = fakeFs({ [p]: { head: head("top", ago(6)), tail: toolCall, mtime: ago(0.5) } }, { [p]: ago(1) });
    expect(busyOf(resumed, ["top"]).top.length).toBe(1);
    const no = mayABuilderStart({ ...plan([t("top"), t("lower")]), busy: busyOf(stopped, ["top", "lower"]), task: "lower" });
    expect(no.ok).toBe(false);
    expect(no.why).toContain("«top» (1): not busy: nobody works");
  });

  it("reads a stop from its session's transcript: the task-id, a status that ends it, and the moment of the notification", () => {
    const line = (id: string, status: string, at: string) => JSON.stringify({ type: "user", timestamp: at, message: { content: "<task-notification>\n<task-id>" + id + "</task-id>\n<output-file>/x</output-file>\n<status>" + status + "</status>\n</task-notification>" } });
    const tail = [line("a2", "killed", "2026-12-17T17:05:00.000Z"), line("a9", "completed", "2026-12-17T17:06:00.000Z")].join("\n");
    expect(stoppedAtOf(tail, "a2")).toBe(Date.parse("2026-12-17T17:05:00.000Z"));
    expect(stoppedAtOf(tail, "a3")).toBe(null);
    // A session in REPL mode wraps the notification in an event with at=…
    const wrapped = JSON.stringify({ type: "api-request-blob", message: { content: '<event kind="task-notification" at="2026-12-17T17:07:00.000Z">\n<task-notification>\n<task-id>a4</task-id>\n<status>killed</status>' } });
    expect(stoppedAtOf(wrapped, "a4")).toBe(Date.parse("2026-12-17T17:07:00.000Z"));
  });

  it("the hand «full» is ignored where the record answers; a peer it names counts only while the lead's mail to it has no answer", () => {
    const full = { why: "toyto чинит один блок ревью в #3751", at: iso(ago(3)) };
    const no = mayABuilderStart({ ...plan([t("top", { full }), t("lower")]), task: "lower" });
    expect(no.ok).toBe(false);
    expect(no.why).toContain("not busy");
    const peer = { ...full, peer: "toyto" };
    // No mail of the lead to toyto: the hand alone passes nothing on.
    expect(peerWait(t("top", { full: peer }), NOW, { sent: null, answered: false })).toBe(null);
    expect(peerWait(t("top", { full: peer }), NOW, null)).toBe(null);
    const sent = { sent: { id: "20261217-170000-aaaaaa", at: ago(10) }, answered: false };
    const w = peerWait(t("top", { full: peer }), NOW, sent);
    expect(w?.text).toContain("waits for toyto: mail 20261217-170000-aaaaaa");
    expect(mayABuilderStart({ ...plan([t("top", { full: peer }), t("lower")]), busy: { top: busyReasons({ peer: w }) }, task: "lower" })).toEqual({ ok: true });
    // Answered, older than a day, a short why, or a «peer» that is our own session: nothing.
    expect(peerWait(t("top", { full: peer }), NOW, { ...sent, answered: true })).toBe(null);
    expect(peerWait(t("top", { full: peer }), NOW, { sent: { id: "x", at: ago(25 * 60) }, answered: false })).toBe(null);
    for (const bad of [{ ...peer, why: "short" }, { ...peer, peer: "lead" }, { ...peer, peer: "front" }, { ...peer, peer: "builder" }]) expect(peerWait(t("top", { full: bad }), NOW, sent)).toBe(null);
  });

  it("reads the lead's mail to a peer and the peer's answer from the agents' mail folders", () => {
    const dir = mkdtempSync(join(root, "mail-"));
    const put = (box: string, name: string, from: string, to: string, date: string) => { mkdirSync(join(dir, box, "done"), { recursive: true }); writeFileSync(join(dir, box, "done", name + ".md"), "id: " + name + "\nfrom: " + from + "\nto: " + to + "\ndate: " + date + "\nsubject: x\n\nbody"); };
    const fsOf = { exists: (p: string) => { try { readdirSync(p); return true; } catch { return false; } }, list: (p: string) => readdirSync(p), head: (p: string) => readFileSync(p, "utf8") };
    put("toyto", "m1", "tommos-dev", "toyto", "2026-12-17T16:00:00Z");
    expect(readPeerMail(fsOf, dir, "tommos-dev", "toyto")).toEqual({ sent: { id: "m1", at: Date.parse("2026-12-17T16:00:00Z") }, answered: false });
    put("tommos-dev", "m2", "toyto", "tommos-dev", "2026-12-17T16:30:00Z");
    expect(readPeerMail(fsOf, dir, "tommos-dev", "toyto")?.answered).toBe(true);
    put("toyto", "m3", "tommos-dev", "toyto", "2026-12-17T17:00:00Z");
    expect(readPeerMail(fsOf, dir, "tommos-dev", "toyto")).toEqual({ sent: { id: "m3", at: Date.parse("2026-12-17T17:00:00Z") }, answered: false });
  });

  it("17 Dec 18:11: «waits for front's free place» on five tasks with no worker passes nothing on — the hook refuses the task below, the CPU guard's turn stops at the first", () => {
    const mark = { why: "waits for front's free place: the front's builders are all busy", at: iso(ago(1)), peer: "front" };
    const five = ["a", "b", "c", "d", "e"].map((id) => t(id, { full: mark }));
    const tasks = [...five, t("lower")];
    // The record: nobody works any of them; no PR in check, no deploy, no job, no mail.
    const busy = Object.fromEntries(tasks.map((x) => [x.id as string, busyReasons({ builder: null, ps: [], deploys: [], procs: [], waits: [], peer: peerWait(x, NOW, { sent: null, answered: false }) })]));
    expect(theTurn({ approved: tasks.map((x) => x.id as string), paused: [], tasks, now: NOW, busy }).turn).toEqual(["a"]);
    const no = mayABuilderStart({ ...plan(tasks), busy, task: "lower" });
    expect(no.ok).toBe(false);
    expect(no.why).toContain("«a» (1): not busy: nobody works");
    // A task below the first gets no builder either: «b» stays out of the turn.
    expect(mayABuilderStart({ ...plan(tasks), busy, task: "b" }).ok).toBe(false);
    // The CPU guard calls theTurn with no count: it reads the record plan-live wrote, and the hand marks still pass nothing on.
    const f = join(root, "busy-guard.json");
    writeFileSync(f, JSON.stringify({ at: new Date().toISOString(), tasks: busy, unread: {} }));
    const before = process.env.MEANDER_BUSY;
    process.env.MEANDER_BUSY = f;
    try { expect(theTurn({ approved: tasks.map((x) => x.id as string), paused: [], tasks, now: Date.now() }).turn).toEqual(["a"]); }
    finally { if (before === undefined) delete process.env.MEANDER_BUSY; else process.env.MEANDER_BUSY = before; }
  });

  it("a wait the record shows passes the turn on: a nightly date, a mail not come", () => {
    const busy = { a: busyReasons({ waits: ["ночной прогон 2026-12-18"] }), b: busyReasons({ waits: ["письмо от toyto"] }) };
    expect(busySaid(busy.a)).toBe("busy: waits for ночной прогон 2026-12-18");
    expect(mayABuilderStart({ ...plan([t("a"), t("b"), t("c")]), busy, task: "c" })).toEqual({ ok: true });
  });

  it("the turn reads the same count: a busy task passes the turn on, a task the record calls idle stops it", () => {
    const busy = { a: [{ kind: "gates", text: "PR #1 in check" }], b: [] };
    expect(theTurn({ approved: ["a", "b", "c"], paused: [], tasks: [t("a"), t("b"), t("c")], now: NOW, busy })).toMatchObject({ first: "b", turn: ["a", "b"] });
  });

  it("refuses when the count could not be read, and says what was not read (fail-closed)", () => {
    const no = mayABuilderStart({ ...plan([t("top"), t("lower")]), busy: null, unreadWhy: "the record of busy is 900 s old", task: "lower" });
    expect(no.ok).toBe(false);
    expect(no.why).toContain("900 s old");
    const part = mayABuilderStart({ ...plan([t("top"), t("lower")]), busy: { top: [] }, unread: { top: "PR #3751: GitHub не ответил" }, task: "lower" });
    expect(part.ok).toBe(false);
    expect(part.why).toContain("GitHub не ответил");
    // The top task needs no count.
    expect(mayABuilderStart({ ...plan([t("top"), t("lower")]), busy: null, unreadWhy: "x", task: "top" })).toEqual({ ok: true });
  });
});

describe("Hold by itself", () => {
  const nightStep = { label: "Ночной прогон 18 дек прошёл", nightly: "2026-12-18" };
  it("a task whose only open step is a nightly not run yet waits outside; a red nightly is work; an unread one decides nothing", () => {
    expect(waitOfTask({ own: [nightStep], steps: [{ done: false }] })).toEqual({ outside: ["ночной прогон 2026-12-18"] });
    expect(waitOfTask({ own: [nightStep], steps: [{ done: false, red: true }] }).work).toBeTruthy();
    expect(waitOfTask({ own: [nightStep], steps: [{ done: false, unread: true, why: "ночной прогон 2026-12-18" }] }).unread).toBeTruthy();
    const meta = { label: "Meta одобрила приложение", waits: "outside" };
    expect(waitOfTask({ own: [{ label: "x", pr: 1, is: "merged" }, meta], steps: [{ done: true }, { done: false }] })).toEqual({ outside: ["Meta одобрила приложение"] });
    expect(waitOfTask({ own: [{ label: "Сборка", by: "builder" }, meta], steps: [{ done: false }, { done: false }] }).work).toBeTruthy();
  });

  it("moves a running task that only waits outside and that nobody works into Hold, and out when the nightly ran; one line each", () => {
    const live = [t("night")];
    const into = holdMoves({ live, paused: [], started: [], held: {}, waitOf: { night: { outside: ["ночной прогон 2026-12-18"] } }, busy: {}, now: NOW });
    expect(into.paused).toEqual(["night"]);
    expect(into.held.night.why).toBe("ночной прогон 2026-12-18");
    expect(into.moves).toEqual([{ id: "night", line: "в Hold: ждёт ночной прогон 2026-12-18" }]);
    // Busy by the record: it stays in the order.
    expect(holdMoves({ live, paused: [], started: [], held: {}, waitOf: { night: { outside: ["x"] } }, busy: { night: [{ kind: "builder", text: "b" }] }, now: NOW }).moves).toEqual([]);
    const out = holdMoves({ live, paused: ["night"], started: [], held: into.held, waitOf: { night: { work: "все шаги доказаны" } }, busy: {}, now: NOW });
    expect(out.paused).toEqual([]);
    expect(out.held.night).toBeUndefined();
    expect(out.moves[0].line).toMatch(/^из Hold: /);
    // Unread: no move, in or out.
    expect(holdMoves({ live, paused: ["night"], started: [], held: into.held, waitOf: { night: { unread: "ночной прогон" } }, busy: {}, now: NOW }).moves).toEqual([]);
  });

  it("never takes out a task Yura paused by his own press; never holds again a task he started from the program's Hold", () => {
    const mine = holdMoves({ live: [t("mine")], paused: ["mine"], started: [], held: {}, waitOf: { mine: { work: "все шаги доказаны" } }, busy: {}, now: NOW });
    expect(mine.paused).toEqual(["mine"]);
    expect(mine.moves).toEqual([]);
    // He pressed «Запуск» on a task the program held: the same wait does not hold it again.
    const held = { night: { at: iso(ago(30)), why: "ночной прогон 2026-12-18" } };
    const his = holdMoves({ live: [t("night")], paused: [], started: ["night"], held, waitOf: { night: { outside: ["ночной прогон 2026-12-18"] } }, busy: {}, now: NOW });
    expect(his.paused).toEqual([]);
    expect(his.moves).toEqual([]);
  });

  it("the order is never written: the file of approvals keeps «approved» and every other field, only «paused» changes", () => {
    const before = { approved: ["b", "a", "c"], paused: ["x"], started: ["s"], checked: ["k"], declined: ["d"], at: "2026-12-17T10:00:00Z" };
    const after = JSON.parse(theApprovalsAfter(JSON.stringify(before), ["x", "a"]));
    expect(after).toEqual({ ...before, paused: ["x", "a"] });
  });
});

// ---- End to end: plan-live with a fake «gh», then the hook of Agent on the record plan-live wrote ----
const PLAN_LIVE = join(import.meta.dir, "../../daemon/plan-live.mjs");
const HOOK = join(import.meta.dir, "../../check/a-builder-works-only-the-top-tasks.py");
const FAKE_GH = "#!/usr/bin/env node\n" +
  "const a = process.argv.slice(2), out = (x) => { process.stdout.write(typeof x === 'string' ? x : JSON.stringify(x)); process.exit(0); };\n" +
  "if (a[0] === 'api' && a[1] === 'graphql') { const q = a.find((x) => x.startsWith('query=')).slice(6), repo = {};\n" +
  "  for (const m of q.matchAll(/p([0-9]+):pullRequest\\(number:([0-9]+)\\)/g)) repo['p' + m[1]] = { number: +m[2], state: 'OPEN', isDraft: false, mergedAt: null, baseRefName: 'main', commits: { nodes: [{ commit: { committedDate: '2026-12-17T10:00:00Z', messageHeadline: 'x', checkSuites: { nodes: [{ checkRuns: { nodes: [{ name: 'check', status: 'IN_PROGRESS', conclusion: null, startedAt: '2026-12-17T10:00:00Z' }] } }] } } }] } };\n" +
  "  out({ data: { repository: repo } }); }\n" +
  "out('[]');\n";

function aBox(tasks: Task[], yuri: Record<string, unknown>, cache: Record<string, unknown>) {
  const dir = mkdtempSync(join(root, "box-"));
  const planDir = join(dir, "plan"), state = join(dir, "state"), bin = join(dir, "bin"), agents = join(dir, "agents");
  for (const d of [planDir, state, bin, agents, join(dir, "sess", "tasks")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(planDir, "tasks.json"), JSON.stringify(tasks));
  writeFileSync(join(planDir, "yuri.json"), JSON.stringify(yuri));
  writeFileSync(join(state, "cache.json"), JSON.stringify({ at: Date.now() + 600000, migrations: {}, anc: {}, ...cache }));
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, JSON.stringify({ planDir, approvalsFile: "yuri.json", repo: "o/r", repoDir: dir, taskOutputs: join(dir, "sess", "tasks") + "/", stateDir: state, agentsDir: agents, timeZone: "Europe/London" }));
  const env = { ...process.env, PATH: bin + ":" + process.env.PATH, MEANDER_CONFIG: cfg, TZ: "UTC" };
  const live = () => { const r = spawnSync("node", [PLAN_LIVE], { env, encoding: "utf8" }); return JSON.parse(r.stdout); };
  const hook = (task: string, more: Record<string, string> = {}) => {
    const r = spawnSync("python3", [HOOK], { input: JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "general-purpose", prompt: "Build.\ntask: " + task } }), encoding: "utf8",
      env: { ...env, MEANDER_PLAN: planDir, MEANDER_LOAD: "0", MEANDER_CORES: "8", MEANDER_REFRESH: "false", ...more } });
    expect(r.status).toBe(0);
    return r.stdout.trim() ? (JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason as string) : "";
  };
  const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));
  return { dir, planDir, state, agents, cfg, live, hook, yuri: () => read(join(planDir, "yuri.json")), tasks: () => read(join(planDir, "tasks.json")) as any[], setCache: (c: object) => writeFileSync(join(state, "cache.json"), JSON.stringify({ at: Date.now() + 600000, migrations: {}, anc: {}, ...c })) };
}

describe("end to end: plan-live writes the count, the hook reads it", () => {
  it("a PR of the top task in check lets the lower task have a builder; with no PR in check the hook refuses and names what it counted", () => {
    const now = new Date().toISOString();
    const box = aBox([t("top", { prs: [3751], steps: [{ label: "#3751 слит", pr: 3751, is: "merged" }], textAt: now }), t("lower", { steps: [{ label: "Сборка", by: "builder" }] })], { approved: ["top", "lower"], paused: [] }, {});
    const out = box.live();
    expect(busySaid(out.busy.top)).toContain("PR #3751 in check");
    expect(box.hook("lower")).toBe("");
    // The same plan with no PR: the record says nobody works the top task.
    writeFileSync(join(box.planDir, "tasks.json"), JSON.stringify([t("top", { steps: [{ label: "Сборка", by: "builder" }] }), t("lower")]));
    box.live();
    const no = box.hook("lower");
    expect(no).toContain("«top» (1): not busy: nobody works");
  }, 60000);

  it("a record of busy that is stale and cannot be renewed refuses the lower task with its reason (fail-closed)", () => {
    const box = aBox([t("top"), t("lower")], { approved: ["top", "lower"], paused: [] }, {});
    writeFileSync(join(box.state, "busy.json"), JSON.stringify({ at: new Date(Date.now() - 900000).toISOString(), tasks: { top: [{ kind: "builder", text: "builder x" }] } }));
    const no = box.hook("lower");
    expect(no).toMatch(/record of busy .*old/);
    expect(box.hook("top")).toBe("");
  }, 60000);

  it("Hold in by a nightly date not come, out when the nightly ran; a task Yura paused stays; the order and his fields are never written", () => {
    const night = { label: "Ночной прогон 18 дек прошёл", nightly: "2026-12-18" };
    const yuri = { approved: ["night", "mine", "other"], paused: ["mine"], started: [], checked: ["c"], declined: ["d"], at: "2026-12-17T10:00:00Z" };
    const box = aBox([t("night", { steps: [night], note: "старая заметка" }), t("mine", { steps: [night] }), t("other", { steps: [{ label: "Сборка", by: "builder" }] })], yuri, { nightly: {} });
    box.live();
    expect(box.yuri()).toEqual({ ...yuri, paused: ["mine", "night"] });
    expect(box.tasks().find((x) => x.id === "night").note).toBe("в Hold: ждёт ночной прогон 2026-12-18. старая заметка");
    const log = readFileSync(join(box.planDir, "plan.log"), "utf8").trim().split("\n");
    expect(log.length).toBe(1);
    expect(log[0]).toContain("night: в Hold: ждёт ночной прогон 2026-12-18");
    // A second run moves nothing and writes no second line.
    box.live();
    expect(readFileSync(join(box.planDir, "plan.log"), "utf8").trim().split("\n").length).toBe(1);
    // The night ran green: the program takes out its own task only.
    box.setCache({ nightly: { "2026-12-18": "success" } });
    box.live();
    expect(box.yuri()).toEqual({ ...yuri, paused: ["mine"] });
    expect(box.tasks().find((x) => x.id === "night").note).toMatch(/^из Hold: /);
    expect(readFileSync(join(box.planDir, "plan.log"), "utf8").trim().split("\n").length).toBe(2);
  }, 60000);
});

// ---- The plan check counts as the hook does ----
const CHECK = join(import.meta.dir, "../../check/the-plan-matches-the-record.js");
const DAEMON = join(import.meta.dir, "../../daemon");
describe("the plan check says OUT OF TURN only by the count of the hook", () => {
  const run = (setup: (agents: string) => void) => {
    const box = aBox([], { approved: [] }, {});
    for (const f of readdirSync(DAEMON).filter((f) => f.endsWith(".mjs"))) copyFileSync(join(DAEMON, f), join(box.planDir, f));
    const now = new Date().toISOString(), due = new Date(Date.now() + 3600e3).toISOString();
    const tasks = [t("top", { steps: [{ label: "Сборка", by: "builder" }], due, textAt: now }), t("lower", { steps: [{ label: "Сборка", by: "builder" }], due, textAt: now })];
    writeFileSync(join(box.planDir, "tasks.json"), JSON.stringify(tasks));
    writeFileSync(join(box.planDir, "yuri.json"), JSON.stringify({ approved: ["top", "lower"], paused: [] }));
    // cores.json says a turn of one and the cores busy: the old check read that turn.
    writeFileSync(join(box.planDir, "cores.json"), JSON.stringify({ busy3: 90, turn: ["top"] }));
    mkdirSync(join(box.dir, "inbox"), { recursive: true });
    setup(box.agents);
    const r = spawnSync("node", [CHECK], { env: { ...process.env, HOME: box.dir, PATH: join(box.dir, "bin") + ":" + process.env.PATH, MEANDER_CONFIG: box.cfg, TZ: "UTC" }, encoding: "utf8" });
    return r.stdout;
  };
  const builder = (agents: string, s: string, id: string, task: string, last = toolCall) => {
    mkdirSync(join(agents, s, "subagents"), { recursive: true });
    writeFileSync(join(agents, s, "subagents", "agent-" + id + ".jsonl"), head(task, Date.now() - 60000) + "\n" + last + "\n");
  };

  it("for a lower task whose task above has one builder only (17 Dec 23:05), and not once the task above has two", () => {
    const one = run((a) => { builder(a, "s1", "a1b2c3d4e5", "top"); builder(a, "s1", "f6e5d4c3b2", "lower"); });
    expect(one).toContain("lower: OUT OF TURN");
    expect(one).toContain("one builder opens no turn below it");
    const said = run((a) => { builder(a, "s1", "a1b2c3d4e5", "top"); builder(a, "s1", "0a1b2c3d4e", "top"); builder(a, "s1", "f6e5d4c3b2", "lower"); });
    expect(said).not.toContain("lower: OUT OF TURN");
  }, 60000);

  it("not for a lower task whose builder was stopped (its session recorded «killed»)", () => {
    const said = run((a) => {
      builder(a, "s1", "f6e5d4c3b2", "lower");
      writeFileSync(join(a, "s1.jsonl"), JSON.stringify({ type: "user", timestamp: new Date(Date.now() + 1000).toISOString(), message: { content: "<task-notification>\n<task-id>f6e5d4c3b2</task-id>\n<status>killed</status>\n</task-notification>" } }) + "\n");
    });
    expect(said).not.toContain("lower: OUT OF TURN");
  }, 60000);

  it("yes for a live builder of the lower task while the task above is not busy, naming what it counted", () => {
    const said = run((a) => builder(a, "s1", "f6e5d4c3b2", "lower"));
    expect(said).toContain("lower: OUT OF TURN");
    expect(said).toContain("«top» (1): not busy");
  }, 60000);
});

describe("busyReasons recognizes GitHub Merge Queue and CI v2 checks", () => {
  it("marks an open PR busy when in merge queue, or when ciV2 / semanticReview is running or queued", async () => {
    const { busyReasons } = await import("../../daemon/busy.mjs");
    expect(busyReasons({ ps: [{ n: 3865, state: "OPEN", draft: false, inQueue: true, mergeQueueState: "QUEUED" }] })).toEqual([
      { kind: "gates", pr: 3865, text: "PR #3865 in the merge queue (queued)" },
    ]);
    expect(busyReasons({ ps: [{ n: 3869, state: "OPEN", draft: false, ciV2: { status: "IN_PROGRESS" } }] })).toEqual([
      { kind: "gates", pr: 3869, text: "PR #3869 in check (ci-v2 in_progress)" },
    ]);
    expect(busyReasons({ ps: [{ n: 3870, state: "OPEN", draft: false, semanticReview: { status: "QUEUED" } }] })).toEqual([
      { kind: "gates", pr: 3870, text: "PR #3870 in check (semantic-review queued)" },
    ]);
    expect(busyReasons({ ps: [{ n: 3871, state: "OPEN", draft: false, ciV2: { status: "COMPLETED" }, check: { status: "COMPLETED" } }] })).toEqual([]);
  });
});

// 20 Dec 2026: a PR that waits its turn in GitHub's merge queue (no run of its own yet) waits for the queue, not for a person.
describe("a PR in the merge queue makes its task busy, in any state of the queue", () => {
  it("passes the turn on to the task below and names the PR and its place in the queue", () => {
    for (const state of ["QUEUED", "AWAITING_CHECKS", "MERGEABLE"]) {
      const reasons = busyReasons({ ps: [{ n: 3949, state: "OPEN", draft: false, inQueue: true, mergeQueueState: state, mergeQueuePosition: 5, check: { status: "COMPLETED", conclusion: "SUCCESS" } }] });
      expect(busySaid(reasons)).toBe("busy: PR #3949 in the merge queue (position 5, " + state.toLowerCase() + ")");
      const busy = { top: reasons, lower: [] };
      expect(mayABuilderStart({ ...plan([t("top"), t("lower")]), busy, task: "lower" })).toEqual({ ok: true });
      expect(theTurn({ ...plan([t("top"), t("lower")]), busy }).turn).toEqual(["top", "lower"]);
    }
  });

  it("a PR out of the queue whose gates ended is not busy: it waits for a hand", () => {
    const out = busyReasons({ ps: [{ n: 3949, state: "OPEN", draft: false, inQueue: false, mergeQueueState: null, mergeQueuePosition: null, check: { status: "COMPLETED", conclusion: "SUCCESS" } }] });
    expect(out).toEqual([]);
    const no = mayABuilderStart({ ...plan([t("top"), t("lower")]), busy: { top: out, lower: [] }, task: "lower" });
    expect(no.ok).toBe(false);
    expect(no.why).toContain("«top» (1): not busy");
  });
});
