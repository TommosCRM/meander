import { beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { theApp } from "../src/server";

const ORIGIN = "https://plan.example";
let app: ReturnType<typeof theApp>, plan: string, clock: number;
beforeEach(() => {
  plan = mkdtempSync(join(tmpdir(), "plan-"));
  const pages = mkdtempSync(join(tmpdir(), "pages-"));
  for (const f of ["app.html", "app-1.js", "signin.html", "signin-1.js", "manifest.webmanifest", "sw.js"]) writeFileSync(join(pages, f), f);
  writeFileSync(join(plan, "tasks.json"), JSON.stringify([{ id: "a", title: "A", status: "running" }, { id: "q", title: "Q", status: "new", asks: ["Which?"] }]));
  writeFileSync(join(plan, "approvals.json"), JSON.stringify({ approved: ["a"], paused: [], started: [], checked: [], other: 1 }));
  clock = Date.parse("2026-12-02T15:00:00Z");
  app = theApp({ planDir: plan, approvalsFile: "approvals.json", who: { owner: "Alex", lead: "lead" }, stateDir: mkdtempSync(join(tmpdir(), "state-")), rpID: "plan.example", origin: ORIGIN, pages: { dir: pages, publicFiles: new Set(["signin-1.js", "manifest.webmanifest", "sw.js"]) }, now: () => clock, send: null });
  app.readThePlan();
});
const get = (path: string, cookie?: string) => app.fetch(new Request(ORIGIN + path, { headers: cookie ? { cookie } : {} }));
const post = (path: string, body: unknown, cookie?: string, origin = ORIGIN) => app.fetch(new Request(ORIGIN + path, { method: "POST", body: JSON.stringify(body), headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) } }));
const aSession = () => "plan_session=" + app.store.aSession(clock);

describe("the session gate", () => {
  it("the sign-in page and what it loads are open; every other route asks the session", async () => {
    for (const p of ["/signin", "/join", "/signin-1.js", "/manifest.webmanifest", "/sw.js"]) expect([p, (await get(p)).status]).toEqual([p, 200]);
    const home = await get("/");
    expect(home.status).toBe(302);
    expect(home.headers.get("location")).toBe(ORIGIN + "/signin");
    for (const p of ["/api/state", "/events", "/app.html", "/anything", "/app-1.js"]) expect([p, (await get(p)).status]).toEqual([p, 401]);
    expect((await post("/api/press", { kind: "approve", id: "q" })).status).toBe(401);
    expect((await post("/api/say", { kind: "ask", id: "q" })).status).toBe(401);
    expect(JSON.parse(readFileSync(join(plan, "approvals.json"), "utf8")).approved).toEqual(["a"]);
  });
  it("a session opens the app; an ended, a forged or an expired one does not", async () => {
    const c = aSession();
    expect((await get("/", c)).status).toBe(200);
    expect((await get("/api/state", c)).status).toBe(200);
    expect((await get("/app-1.js", c)).status).toBe(200);
    expect((await get("/..%2Fstate.json", c)).status).toBe(404);
    expect((await get("/api/state", "plan_session=forged")).status).toBe(401);
    clock += 31 * 24 * 3600_000;
    expect((await get("/api/state", c)).status).toBe(401);
  });
  it("logout ends it; a write from another origin is refused even with the session", async () => {
    const c = aSession();
    expect((await post("/api/press", { kind: "approve", id: "q" }, c, "https://evil.example")).status).toBe(403);
    expect((await post("/auth/logout", {}, c)).headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await get("/api/state", c)).status).toBe(401);
  });
  it("a press with the session writes the file of approvals as the pane does, every other field kept", async () => {
    const r = await post("/api/press", { kind: "approve", id: "q" }, aSession());
    expect(r.status).toBe(200);
    const y = JSON.parse(readFileSync(join(plan, "approvals.json"), "utf8"));
    expect(y).toMatchObject({ approved: ["a", "q"], other: 1 });
    expect((await post("/api/press", { kind: "approve", id: "nope" }, aSession())).status).toBe(400);
    expect((await post("/api/press", { kind: "delete", id: "a" }, aSession())).status).toBe(400);
  });
  it("«Отказ» writes declined, sends the pane's words at once, and «Вернуть» takes it back", async () => {
    const r = await post("/api/press", { kind: "decline", id: "a" }, aSession());
    expect(r.status).toBe(200);
    const y = JSON.parse(readFileSync(join(plan, "approvals.json"), "utf8"));
    expect(y).toMatchObject({ approved: [], declined: ["a"], other: 1 });
    const lines = readFileSync(join(plan, "presses.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toContain("Окно плана: Alex нажал «Отказ» у задачи «A» (a). Это решение: задачу не делать.");
    expect((await post("/api/press", { kind: "restore", id: "a" }, aSession())).status).toBe(200);
    expect(JSON.parse(readFileSync(join(plan, "approvals.json"), "utf8")).declined).toEqual([]);
    expect(readFileSync(join(plan, "presses.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  });
  it("«Задать вопрос» appends one line with the pane's words", async () => {
    expect((await post("/api/say", { kind: "ask", id: "q" }, aSession())).status).toBe(200);
    const lines = readFileSync(join(plan, "presses.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([{ at: "2026-12-02T15:00:00.000Z", text: expect.stringContaining("Окно плана: Alex нажал «Задать вопрос» у задачи «Q» (q). Открой AskUserQuestion: один вопрос, первый из: Which?.") }]);
    expect((await post("/api/say", { kind: "ask", id: "a" }, aSession())).status).toBe(400);
  });
});

describe("the one-time link", () => {
  it("holds 15 minutes and opens the registration once; the session cookie is HttpOnly, Secure, SameSite=Strict, 30 days", async () => {
    const link = app.store.aJoinLink(clock);
    const r = await post("/auth/register/options", { link });
    expect(r.status).toBe(200);
    expect(r.headers.get("set-cookie")).toContain("HttpOnly; Secure; SameSite=Strict");
    expect(app.store.useTheLink(link, clock)).toBe(true);
    expect((await post("/auth/register/options", { link })).status).toBe(403);
    const late = app.store.aJoinLink(clock);
    clock += 15 * 60_000 + 1;
    expect((await post("/auth/register/options", { link: late })).status).toBe(403);
    expect((await post("/auth/register/options", { link: "made-up" })).status).toBe(403);
    expect(existsSync(join(plan, "presses.jsonl"))).toBe(false);
  });
  it("with no passkey, the sign-in asks for the link; from another origin it is refused", async () => {
    expect((await post("/auth/login/options", {})).status).toBe(403);
    expect((await post("/auth/register/options", { link: app.store.aJoinLink(clock) }, undefined, "https://evil.example")).status).toBe(403);
  });
});
