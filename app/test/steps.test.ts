import { expect, test } from "bun:test";
// @ts-expect-error plain module
import { proveSteps, readMigrations, readVersion, readAncestor, readMail, cached, stepKey, prRef, readPrs, readPrsKept } from "../../daemon/steps.mjs";

const pr = (o: object) => ({ n: 1, merged: false, live: false, draft: false, mergeOid: "m1", check: null, review: null, ...o });
const go = (own: object[], o: { prs?: object[]; ctx?: object; sticky?: Set<string>; at?: string[]; status?: string } = {}) =>
  proveSteps({ own, by: new Map((o.prs ?? []).map((p: any) => [p.n, p])), ctx: { migrations: new Set(), ancestors: new Map(), mail: null, ...o.ctx }, sticky: o.sticky ?? new Set(), at: new Set(o.at ?? []), status: o.status ?? "new" });

test("merged: done only when the PR merged", () => {
  expect(go([{ label: "a", pr: 1, is: "merged" }], { prs: [pr({})] }).steps[0].done).toBe(false);
  expect(go([{ label: "a", pr: 1, is: "merged" }], { prs: [pr({ merged: true })] }).steps[0].done).toBe(true);
});

test("live: merged AND its merge commit is an ancestor of production; unread says so", () => {
  const own = [{ label: "a", pr: 1, is: "live" }];
  const merged = [pr({ merged: true })];
  expect(go(own, { prs: merged, ctx: { ancestors: new Map([["m1", true]]) } }).steps[0].done).toBe(true);
  expect(go(own, { prs: merged, ctx: { ancestors: new Map([["m1", false]]) } }).steps[0]).toMatchObject({ done: false, runs: true, unread: false });
  // Not compared yet: a wait for the next slow read, not a failed read; it says so and stays in the count as not done.
  const pending = go(own, { prs: merged }).steps[0];
  expect(pending).toMatchObject({ done: false, unread: false });
  expect(pending.label).toContain("выкладка ещё не сверена");
  // The PR itself not read: unread.
  expect(go(own, {}).steps[0]).toMatchObject({ done: false, unread: true });
  expect(go(own, { prs: [pr({})], ctx: { ancestors: new Map([["m1", true]]) } }).steps[0].done).toBe(false);
});

test("check and review: as before, and red", () => {
  const own = [{ label: "t", pr: 1, is: "check" }];
  expect(go(own, { prs: [pr({ check: { conclusion: "SUCCESS" } })] }).steps[0].done).toBe(true);
  expect(go(own, { prs: [pr({ check: { status: "IN_PROGRESS" } })] }).steps[0].runs).toBe(true);
  const red = go(own, { prs: [pr({ check: { conclusion: "FAILURE" } })], status: "running" }).steps[0];
  expect(red).toMatchObject({ red: true, runs: false });
  expect(red.label).toContain("красные");
});

test("migration: a row in schema_migrations; a failed read is «не прочитано», never done", () => {
  const own = [{ label: "m", migration: "20261215090000" }];
  expect(go(own, { ctx: { migrations: new Set(["20261215090000"]) } }).steps[0].done).toBe(true);
  expect(go(own, { ctx: { migrations: new Set() } }).steps[0]).toMatchObject({ done: false, unread: false });
  const failed = go(own, { ctx: { migrations: null } }).steps[0];
  expect(failed).toMatchObject({ done: false, unread: true });
  expect(failed.label).toContain("не прочитано");
});

test("mail and by:'yuri'", () => {
  const m = { from: "wintermute", since: "2026-12-15T00:00:00Z" };
  expect(go([{ label: "x", mail: m }], { ctx: { mail: (c: any) => c === m } }).steps[0].done).toBe(true);
  expect(go([{ label: "x", mail: m }], { ctx: { mail: () => false } }).steps[0].done).toBe(false);
  expect(go([{ label: "x", mail: m }]).steps[0].unread).toBe(true);
  expect(go([{ label: "y", by: "yuri" }]).steps[0]).toMatchObject({ done: false, unproven: false });
  expect(go([{ label: "y", by: "yuri", done: true }]).steps[0].done).toBe(true);
});

test("running task: the first step not done runs; a step waiting for Yuri waits, not runs", () => {
  const own = [{ label: "1", by: "yuri", done: true }, { label: "2", migration: "20261215090000" }, { label: "3", migration: "20261215100000" }];
  const r = go(own, { status: "running" }).steps;
  expect(r.map((s: any) => s.runs)).toEqual([false, true, false]);
  expect(go(own, { status: "new" }).steps.some((s: any) => s.runs)).toBe(false);
  const w = go([{ label: "1", by: "yuri", done: true }, { label: "2", by: "yuri" }, { label: "3", migration: "20261215100000" }], { status: "running" }).steps;
  expect(w.map((s: any) => [s.runs, s.waits])).toEqual([[false, false], [false, true], [false, false]]);
});

test("no condition and no done: unproven", () => {
  const s = go([{ label: "a" }, { label: "b", done: true }, { label: "c", by: "builder" }]).steps;
  // a hand «done» with no condition is a claim, not proof: it stays unproven (hand); a builder's step is read from the record (17 Dec)
  expect(s.map((x: any) => x.unproven)).toEqual([true, true, false]);
  expect(s.map((x: any) => x.done)).toEqual([false, false, false]);
});

test("sticky: a proven step stays done when a later read fails, and newly proven keys are handed back", () => {
  const own = [{ label: "m", migration: "20261215090000" }];
  const first = go(own, { ctx: { migrations: new Set(["20261215090000"]) } });
  expect(first.proved).toEqual([stepKey(own[0])]);
  const later = go(own, { ctx: { migrations: null }, sticky: new Set(first.proved) });
  expect(later.steps[0]).toMatchObject({ done: true, unread: false });
  expect(later.proved).toEqual([]);
});

test("readMigrations: one query for all, parses psql output, null on failure", async () => {
  const calls: string[][] = [];
  const run = async (_c: string, a: string[]) => (calls.push(a), "version\n20261215090000\n(1 row)\n");
  const got = await readMigrations(run, "bash /x/sql.sh", ["20261215090000", "20261215100000"]);
  expect([...got]).toEqual(["20261215090000"]);
  expect(calls.length).toBe(1);
  expect(calls[0][0]).toBe("/x/sql.sh");
  expect(calls[0][1]).toContain("'20261215090000','20261215100000'");
  expect(await readMigrations(async () => null, "bash s", ["20261215090000"])).toBeNull();
  expect(await readMigrations(async () => "boom", "bash s", ["20261215090000"])).toBeNull();
  expect(await readMigrations(run, undefined, ["20261215090000"])).toBeNull();
  expect(await readMigrations(run, "bash s", ["x'; drop"])).toBeNull();
});

test("readVersion and readAncestor", async () => {
  expect(await readVersion(async () => ({ json: async () => ({ commit: "abc" }) }), "u")).toBe("abc");
  expect(await readVersion(async () => { throw new Error("down"); }, "u")).toBeNull();
  const st = (s: string | null) => async () => s;
  expect(await readAncestor(st("ahead\n"), "o/r", "m", "d")).toBe(true);
  expect(await readAncestor(st("identical"), "o/r", "m", "d")).toBe(true);
  expect(await readAncestor(st("diverged"), "o/r", "m", "d")).toBe(false);
  expect(await readAncestor(st("behind"), "o/r", "m", "d")).toBe(false);
  expect(await readAncestor(st(null), "o/r", "m", "d")).toBeNull();
});

test("readMail: a file from that sender after the time, in new or done", () => {
  const files: Record<string, { mtime: number; head: string }> = {
    "/mail/lead/new/a.eml": { mtime: Date.parse("2026-12-14T00:00:00Z"), head: "From: Wintermute" },
    "/mail/lead/done/b-wintermute.eml": { mtime: Date.parse("2026-12-15T10:00:00Z"), head: "" },
  };
  const fs = { exists: (d: string) => Object.keys(files).some(f => f.startsWith(d + "/")), list: (d: string) => Object.keys(files).filter(f => f.startsWith(d + "/")).map(f => f.slice(d.length + 1)), mtime: (p: string) => files[p].mtime, head: (p: string) => files[p].head };
  const has = readMail(fs, "/mail", "lead");
  expect(has({ from: "wintermute", since: "2026-12-15T00:00:00Z" })).toBe(true);
  expect(has({ from: "wintermute", since: "2026-12-16T00:00:00Z" })).toBe(false);
  expect(has({ from: "someone", since: "2026-12-01T00:00:00Z" })).toBe(false);
  expect(readMail(fs, undefined, "lead")({ from: "w", since: "2026-12-01T00:00:00Z" })).toBeNull();
});

test("cached: a read is kept 60 s, a failure too", async () => {
  const cache: Record<string, any> = {};
  let n = 0;
  const read = async () => (n++, null);
  await cached(cache, "k", 1000, read);
  await cached(cache, "k", 30000, read);
  expect(n).toBe(1);
  await cached(cache, "k", 62000, read);
  expect(n).toBe(2);
});


test("prRef: a PR of this repo is a number; another repo's is foreign; anything else is not a PR", () => {
  const R = "TommosCRM/tommos";
  expect(prRef(3689, R)).toEqual({ n: 3689 });
  expect(prRef("#3689", R)).toEqual({ n: 3689 });
  expect(prRef("3689", R)).toEqual({ n: 3689 });
  expect(prRef("tommos#3689", R)).toEqual({ n: 3689 });
  expect(prRef("TommosCRM/tommos#3689", R)).toEqual({ n: 3689 });
  expect(prRef("tommos-site#389", R)).toEqual({ foreign: "tommos-site#389" });
  expect(prRef("TommosCRM/meander#9", R)).toEqual({ foreign: "TommosCRM/meander#9" });
  for (const x of ["junk", 0, -3, 1.5, null, {}, "12; rm -rf /"]) expect(prRef(x, R)).toEqual({ bad: String(x) });
});

test("readPrs: a partial answer keeps what was read and names what was not", async () => {
  const body = JSON.stringify({ data: { repository: { p1: { number: 1, state: "MERGED" }, p2: null } }, errors: [{ type: "NOT_FOUND", path: ["repository", "p2"], message: "Could not resolve to a PullRequest with the number of 2." }] });
  const r = await readPrs(async () => body, "TommosCRM/tommos", [1, 2], "number state");
  expect(r.got[1]).toMatchObject({ number: 1 });
  expect(r.got[2]).toBeUndefined();
  expect(r.miss[2]).toBe("нет такого PR");
  expect(r.error).toBe("");
});

test("readPrs: a whole refusal or no answer marks every PR with its reason", async () => {
  const limit = await readPrs(async () => '{"errors":[{"type":"RATE_LIMIT","message":"API rate limit already exceeded for user ID 1."}]}', "TommosCRM/tommos", [1, 2], "number");
  expect(limit.miss).toEqual({ 1: "API rate limit already exceeded for user ID 1.", 2: "API rate limit already exceeded for user ID 1." });
  expect(limit.error).toContain("rate limit");
  const none = await readPrs(async () => null, "TommosCRM/tommos", [1], "number");
  expect(none.miss[1]).toBe("GitHub не ответил");
  let asked = 0;
  expect((await readPrs(async () => { asked++; return "{}"; }, "TommosCRM/tommos", [], "number")).error).toBe("");
  expect(asked).toBe(0);
});

test("a step of another repo or with no number says so and is unread; a hand «done» with no proof says so and is not unread", () => {
  const ctx = { repo: "TommosCRM/tommos" };
  const [f, b, h] = go([{ label: "x", pr: "tommos-site#389" }, { label: "y", pr: "junk" }, { label: "z", done: true }], { ctx }).steps;
  expect(f).toMatchObject({ done: false, unread: true });
  expect(f.label).toContain("PR другого репозитория");
  expect(b).toMatchObject({ done: false, unread: true });
  expect(b.label).toContain("не номер PR");
  expect(h).toMatchObject({ done: false, unread: false, hand: true });
  expect(h.label).toContain("отмечен рукой, без доказательства");
  // A step whose PR is given as «#N» is read as N.
  expect(go([{ label: "m", pr: "#1", is: "merged" }], { prs: [pr({ merged: true })], ctx }).steps[0].done).toBe(true);
});

test("an unread step carries why, for the error line", () => {
  const s = go([{ label: "a", pr: 7, is: "merged" }, { label: "m", migration: "20261215090000" }], { ctx: { migrations: null, why: (n: number) => (n === 7 ? "нет такого PR" : null) } }).steps;
  expect(s[0].why).toBe("#7: нет такого PR");
  expect(s[1].why).toBe("миграция 20261215090000");
});

test("readPrsKept: a kept merged PR is not asked; a new merged PR is kept; after a refused read the rest is not asked", async () => {
  const asked: number[][] = [];
  const run = async (_: string, a: string[]) => {
    const ns = [...a[3].matchAll(/number:([0-9]+)/g)].map((m) => +m[1]);
    asked.push(ns);
    if (ns.includes(3)) return '{"errors":[{"type":"RATE_LIMIT","message":"API rate limit already exceeded"}]}';
    return JSON.stringify({ data: { repository: Object.fromEntries(ns.map((n) => ["p" + n, { number: n, state: n === 2 ? "OPEN" : "MERGED" }])) } });
  };
  const kept: Record<string, object> = { 1: { number: 1, state: "MERGED" } };
  const r = await readPrsKept(run, "TommosCRM/tommos", [1, 4, 5, 2, 3, 6], "number state", kept, 2);
  expect(asked).toEqual([[4, 5], [2, 3]]);
  expect(Object.keys(r.got).map(Number)).toEqual([1, 4, 5]);
  expect(r.miss).toEqual({ 2: "API rate limit already exceeded", 3: "API rate limit already exceeded", 6: "API rate limit already exceeded" });
  expect(r.error).toContain("rate limit");
  expect(Object.keys(kept).map(Number)).toEqual([1, 4, 5]);
  expect(r.changed).toBe(true);
});

test("readPrsKept: no new read starts after the time budget; the rest is named", async () => {
  let t = 0;
  const run = async (_: string, a: string[]) => { t += 7000; const ns = [...a[3].matchAll(/number:([0-9]+)/g)].map((m) => +m[1]); return JSON.stringify({ data: { repository: Object.fromEntries(ns.map((n) => ["p" + n, { number: n, state: "OPEN" }])) } }); };
  const r = await readPrsKept(run, "TommosCRM/tommos", [1, 2, 3, 4, 5, 6], "number state", {}, 2, 12000, () => t);
  expect(Object.keys(r.got).map(Number)).toEqual([1, 2, 3, 4]);
  expect(r.miss[5]).toContain("не успели");
});

test("a line aside (another repo) is never the step in hand", () => {
  const s = go([{ label: "x", pr: "tommos-site#389" }, { label: "m", migration: "20261215090000" }], { ctx: { repo: "TommosCRM/tommos" }, status: "running" }).steps;
  expect(s[0]).toMatchObject({ aside: true, runs: false });
  expect(s[1].runs).toBe(true);
});
