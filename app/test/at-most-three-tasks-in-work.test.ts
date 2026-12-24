/** At most three tasks are in work (Yura, 24 Dec 2026, 16:38): daemon/places.mjs, and the hook of builders that asks it. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { free, holds, stopped, take, waits } from "../../daemon/places.mjs";

const now = Date.parse("2026-12-24T17:00:00Z");
type Place = Record<string, any>;
const three = (): Place[] => { const all: Place[] = []; for (const task of ["a", "b", "c"]) expect(take(all, { task, who: "builder " + task, now }).ok).toBe(true); return all; };
const proof = { by: "the lead", where: "QA, Flow at 1440", saw: "the press opened the envelope", shown: "/x.png", exists: () => true, now };

describe("the three places of work", () => {
  it("refuses the fourth task and names the three; one that has a place goes on", () => {
    const all = three(), no = take(all, { task: "d", who: "builder d", now });
    expect(no.ok).toBe(false);
    for (const w of ["«a», builder a", "«b»", "«c»", "17:00"]) expect(no.why).toContain(w);
    expect(all).toHaveLength(3);
    expect(take(all, { task: "a", who: "another", now }).ok).toBe(true);
    expect(all[0].who).toBe("builder a");
  });

  it("frees a place only by a proof that another one than the builder saw", () => {
    const all = three();
    expect(free(all, { task: "a", ...proof, saw: "ok" }).ok).toBe(false);
    expect(free(all, { task: "a", ...proof, by: "Builder A" }).why).toContain("built it");
    expect(free(all, { task: "a", ...proof, exists: () => false }).ok).toBe(false);
    expect(take(all, { task: "d", who: "d", now }).ok).toBe(false);
    expect(free(all, { task: "a", ...proof }).ok).toBe(true);
    expect(take(all, { task: "d", who: "d", now }).ok).toBe(true);
  });

  it("frees a place by Yura's typed words, never by a machine's line", () => {
    const all = three(), lines = [{ id: "1", kind: "typed", machine: true, text: "x" }, { id: "2", kind: "typed", machine: false, text: "stop it" }];
    expect(stopped(all, { task: "a", words: "1", lines, now }).ok).toBe(false);
    expect(stopped(all, { task: "a", words: "2", lines, now }).ok).toBe(true);
  });

  it("a wait holds no place only while the question is open, or until the named day", () => {
    const all = three(), questions = [{ id: "q-1", task: "a", state: "open" }];
    expect(waits(all, { task: "a", now }).ok).toBe(false);
    expect(waits(all, { task: "b", question: "q-1", questions, now }).ok).toBe(false);
    expect(waits(all, { task: "a", person: "Lev", until: "2027-02-01", now }).ok).toBe(false);
    expect(waits(all, { task: "a", question: "q-1", questions, now }).ok).toBe(true);
    expect(holds(all[0], all, questions, now)).toBe(false);
    expect(holds(all[0], all, [{ ...questions[0], state: "answered" }], now)).toBe(true);
    expect(waits(all, { task: "b", person: "Lev", until: "2026-12-26", now }).ok).toBe(true);
    expect(holds(all[1], all, [], now)).toBe(false);
    expect(holds(all[1], all, [], Date.parse("2026-12-26T00:00:01Z"))).toBe(true);
  });

  it("an answer to a task that waited does not make a fourth place", () => {
    const all = three(), questions = [{ id: "q-1", task: "a", state: "open" }];
    waits(all, { task: "a", question: "q-1", questions, now });
    expect(take(all, { task: "d", who: "d", questions, now }).ok).toBe(true);
    const answered = [{ ...questions[0], state: "answered" }];
    expect(take(all, { task: "e", who: "e", questions: answered, now }).ok).toBe(false);
  });

  it("a critical defect pushes the lowest task of the order out, until it is proved", () => {
    const all = three();
    expect(take(all, { task: "z", who: "z", critical: "Sign opens nothing", order: ["a", "b", "c"], now }).ok).toBe(true);
    expect(all.filter((p) => holds(p, all, [], now)).map((p) => p.task)).toEqual(["a", "b", "z"]);
    expect(free(all, { task: "z", ...proof }).ok).toBe(true);
    expect(all.filter((p) => holds(p, all, [], now)).map((p) => p.task)).toEqual(["a", "b", "c"]);
  });
});

describe("the hook of builders", () => {
  const root = mkdtempSync(join(tmpdir(), "three-places-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const ids = ["a", "b", "c", "d"], busy = join(root, "busy.json"), IN_CHECK = [{ kind: "gates", pr: 1, text: "PR #1 in check" }];
  writeFileSync(join(root, "yuri.json"), JSON.stringify({ approved: ids, paused: [] }));
  writeFileSync(join(root, "tasks.json"), JSON.stringify(ids.map((id) => ({ id, status: "running" }))));
  const start = (task: string, places = join(root, "places.json")) => {
    writeFileSync(busy, JSON.stringify({ at: new Date().toISOString(), tasks: { a: IN_CHECK, b: IN_CHECK, c: IN_CHECK }, unread: {} }));
    const done = spawnSync("python3", [join(import.meta.dir, "../../check/a-builder-works-only-the-top-tasks.py")], {
      input: JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "general-purpose", prompt: "Build it.\ntask: " + task } }), encoding: "utf8",
      env: { ...process.env, MEANDER_PLAN: root, MEANDER_LOAD: "0", MEANDER_CORES: "8", MEANDER_BUSY: busy, MEANDER_REFRESH: "false", MEANDER_PLACES: places },
    });
    return done.stdout.trim() ? (JSON.parse(done.stdout).hookSpecificOutput.permissionDecisionReason as string) : "";
  };

  it("starts three tasks and refuses a builder of the fourth, though the rule of the turn lets it pass", () => {
    for (const t of ["a", "b", "c"]) expect(start(t)).toBe("");
    expect(start("d")).toContain("3 tasks are in work");
    expect(start("d", join(root, "nobody.json"))).toBe("");
  });

  it("refuses when the places cannot be read", () => {
    writeFileSync(join(root, "broken.json"), "{");
    expect(start("a", join(root, "broken.json"))).not.toBe("");
  });
});
