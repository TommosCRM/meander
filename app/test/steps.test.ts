import { expect, test } from "bun:test";
// @ts-expect-error plain module
import { proveSteps, readMigrations, readVersion, readAncestor, readMail, cached, stepKey } from "../../daemon/steps.mjs";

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
  const unread = go(own, { prs: merged }).steps[0];
  expect(unread).toMatchObject({ done: false, unread: true });
  expect(unread.label).toContain("не прочитано");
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
  // a hand «done» with no condition is a claim, not proof: it stays unproven (hand)
  expect(s.map((x: any) => x.unproven)).toEqual([true, true, true]);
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
