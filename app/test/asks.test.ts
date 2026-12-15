import { expect, test } from "bun:test";
// @ts-expect-error plain module
import { askText, openAsks, asksWithNoProof, readOnlySql, rowsOf, checkProof, markAsksDone, closeAsks, ASK_EVERY_MS } from "../../daemon/asks.mjs";
// @ts-expect-error plain module
import { computedLine } from "../../daemon/record.mjs";

const STRIPE = "select 1 from connections where integration='stripe' and state='working'";
const rd = (o: object = {}) => ({ sql: async () => "?column?\n1\n(1 row)", http: async () => 200, pr: async () => ({ merged: true, live: false }), ...o });

test("an ask is a string or {text, proof, doneAt}; a done ask is not waiting", () => {
  const list = ["a", { text: "b", proof: { pr: 1, is: "merged" } }, { text: "c", doneAt: "2026-12-15T10:00:00Z" }, { text: " " }, 5];
  expect(openAsks(list).map(askText)).toEqual(["a", "b"]);
  expect(openAsks(undefined)).toEqual([]);
});

test("the plan check names a task with an open ask and no proof", () => {
  const t = (id: string, status: string, asks: unknown[]) => ({ id, status, asks });
  expect(asksWithNoProof([t("x", "running", ["q"]), t("y", "blocked", [{ text: "q", proof: { http: "https://a" } }]), t("z", "done", ["q"]), t("w", "new", [{ text: "q", doneAt: "t" }]), t("v", "blocked", ["q", "r"])]))
    .toEqual(["ask with no proof: x", "ask with no proof: v"]);
});

test("a sql proof is a read-only select and holds when a row comes back", async () => {
  expect(readOnlySql(STRIPE)).toBe(true);
  for (const bad of ["delete from a", "select 1; drop table a", "select 1 into x", "update a set b=1", "select pg_sleep(9)", "insert into a values (1)"]) expect(readOnlySql(bad)).toBe(false);
  expect(readOnlySql("select 1 where 'delete' = 'delete'")).toBe(true);
  expect(rowsOf("?column?\n1\n(1 row)\n")).toBe(1);
  expect(rowsOf("?column?\n(0 rows)")).toBe(0);
  expect(rowsOf("ERROR")).toBe(null);
  expect(await checkProof({ sql: STRIPE }, rd())).toBe(true);
  expect(await checkProof({ sql: STRIPE }, rd({ sql: async () => "?column?\n(0 rows)" }))).toBe(false);
  expect(await checkProof({ sql: STRIPE }, rd({ sql: async () => null }))).toBe(null);
  expect(await checkProof({ sql: "delete from a" }, rd())).toBe(null);
});

test("an http proof holds on the expected status; a pr proof on merged or live; a failed read is never done", async () => {
  expect(await checkProof({ http: "https://a", expect: 200 }, rd())).toBe(true);
  expect(await checkProof({ http: "https://a", expect: 204 }, rd())).toBe(false);
  expect(await checkProof({ http: "https://a" }, rd({ http: async () => null }))).toBe(null);
  expect(await checkProof({ pr: 7, is: "merged" }, rd())).toBe(true);
  expect(await checkProof({ pr: 7, is: "live" }, rd())).toBe(false);
  expect(await checkProof({ pr: 7, is: "live" }, rd({ pr: async () => ({ merged: true, live: true }) }))).toBe(true);
  expect(await checkProof({ pr: 7, is: "live" }, rd({ pr: async () => { throw new Error("x"); } }))).toBe(null);
  expect(await checkProof({ pr: 7, is: "open" }, rd())).toBe(null);
  expect(await checkProof({}, rd())).toBe(null);
});

test("markAsksDone keeps the ask in the file with its time", () => {
  const text = JSON.stringify([{ id: "a", asks: ["connect Stripe", { text: "other", proof: { pr: 1, is: "merged" } }] }, { id: "b", asks: ["connect Stripe"] }]);
  const out = JSON.parse(markAsksDone(text, [{ id: "a", text: "connect Stripe" }], "2026-12-15T22:00:00Z"));
  expect(out[0].asks[0]).toEqual({ text: "connect Stripe", doneAt: "2026-12-15T22:00:00Z" });
  expect(out[0].asks[1].doneAt).toBeUndefined();
  expect(out[1].asks).toEqual(["connect Stripe"]);
  expect(markAsksDone(text, [], "t")).toBe(text);
  expect(markAsksDone(text, [{ id: "zz", text: "q" }], "t")).toBe(text);
});

test("closeAsks reads each proof at most once a minute and closes only what holds", async () => {
  let reads = 0;
  const tasks = [{ id: "a", status: "blocked", asks: [{ text: "connect Stripe", proof: { sql: STRIPE } }, "no proof"] }, { id: "d", status: "done", asks: [{ text: "x", proof: { sql: STRIPE } }] }];
  const r1 = await closeAsks(tasks, {}, 1000, rd({ sql: async () => { reads++; return "?column?\n1\n(1 row)"; } }));
  expect(r1.done).toEqual([{ id: "a", text: "connect Stripe" }]);
  expect(reads).toBe(1);
  const r2 = await closeAsks(tasks, r1.seen, 1000 + ASK_EVERY_MS - 1, rd({ sql: async () => { reads++; return "(1 row)"; } }));
  expect(reads).toBe(1);
  expect(r2.done).toEqual([]);
  const r3 = await closeAsks(tasks, r1.seen, 1000 + ASK_EVERY_MS, rd({ sql: async () => { reads++; return "(0 rows)"; } }));
  expect(reads).toBe(2);
  expect(r3.done).toEqual([]);
});

test("the computed line asks Yuri only for an ask still open", () => {
  expect(computedLine({ builder: null, open: [], asks: [{ text: "done", doneAt: "t" }, { text: "Which kite?" }] }).line).toContain("Which kite?");
  expect(computedLine({ builder: null, open: [], asks: [{ text: "done", doneAt: "t" }] }).line).toBe(null);
});
