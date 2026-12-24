import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeanderDB } from "../src/db";
import { STALL_MS, isApprovedByOwner, parseApproverLogins, type GatesPrRaw } from "../src/gates-prs";
import type { APush } from "../src/push-rule";
import { theApp } from "../src/server";
import { aShipNowRequest } from "../../daemon/ship-now.mjs";

const ORIGIN = "https://meander.example";
const TOKEN = "test-waiting-agent-token-0123456789";

function makePr(over: Partial<GatesPrRaw> = {}): GatesPrRaw {
  return {
    number: 153,
    title: "Batch merge queue max_entries_to_build=3",
    url: "https://github.com/TommosCRM/gates/pull/153",
    createdAt: "2026-12-24T20:00:00.000Z",
    updatedAt: "2026-12-24T20:05:00.000Z",
    author: { login: "tommos-sessions-bot" },
    isDraft: false,
    headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    reviews: [],
    latestReviews: [],
    ...over,
  };
}

describe("TommosCRM/gates approver detection", () => {
  it("supports configurable MEANDER_APPROVER_LOGIN and default logins case-insensitively", () => {
    expect(parseApproverLogins(undefined)).toEqual(["yurikovalov22", "yurikovalov"]);
    expect(parseApproverLogins("custom-owner, BackupOwner")).toEqual(["custom-owner", "backupowner"]);
  });

  it("checks latestReviews when present and falls back to decisive reviews otherwise", () => {
    const logins = parseApproverLogins(undefined);
    expect(isApprovedByOwner(makePr(), logins)).toBe(false);

    // Approved by YuriKovalov22 in latestReviews
    expect(
      isApprovedByOwner(
        makePr({ latestReviews: [{ author: { login: "YuriKovalov22" }, state: "APPROVED", submittedAt: "2026-12-24T21:00:00Z" }] }),
        logins,
      ),
    ).toBe(true);

    // Changes requested overrides prior approval in latestReviews
    expect(
      isApprovedByOwner(
        makePr({
          latestReviews: [{ author: { login: "yurikovalov" }, state: "CHANGES_REQUESTED", submittedAt: "2026-12-24T21:05:00Z" }],
          reviews: [{ author: { login: "yurikovalov" }, state: "APPROVED", submittedAt: "2026-12-24T21:00:00Z" }],
        }),
        logins,
      ),
    ).toBe(false);

    // Fallback to reviews: APPROVED followed by COMMENTED stays APPROVED; followed by DISMISSED does not
    expect(
      isApprovedByOwner(
        makePr({
          latestReviews: [],
          reviews: [
            { author: { login: "YuriKovalov22" }, state: "APPROVED", submittedAt: "2026-12-24T21:00:00Z" },
            { author: { login: "YuriKovalov22" }, state: "COMMENTED", submittedAt: "2026-12-24T21:02:00Z" },
          ],
        }),
        logins,
      ),
    ).toBe(true);
    expect(
      isApprovedByOwner(
        makePr({
          latestReviews: undefined,
          reviews: [
            { author: { login: "YuriKovalov22" }, state: "APPROVED", submittedAt: "2026-12-24T21:00:00Z" },
            { author: { login: "YuriKovalov22" }, state: "DISMISSED", submittedAt: "2026-12-24T21:03:00Z" },
          ],
        }),
        logins,
      ),
    ).toBe(false);
  });
});

describe("gates PR poller, SQLite persistence, deduped push & GET /api/waiting", () => {
  const tempDirs: string[] = [];
  const mkDir = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function setupApp(opts: {
    nowMs?: number;
    openPrs?: GatesPrRaw[];
    failPoll?: boolean;
    dbPath?: string;
    planDir?: string;
    stateDir?: string;
    approverLogin?: string;
  } = {}) {
    const plan = opts.planDir ?? mkDir("wait-plan-");
    const state = opts.stateDir ?? mkDir("wait-state-");
    const pages = mkDir("wait-pages-");
    writeFileSync(join(pages, "app.html"), "app");
    writeFileSync(join(pages, "signin.html"), "signin");
    if (!opts.planDir) {
      writeFileSync(join(plan, "tasks.json"), JSON.stringify([]));
      writeFileSync(join(plan, "yuri.json"), JSON.stringify({ approved: [], paused: [], started: [], checked: [], declined: [] }));
    }
    let clock = opts.nowMs ?? Date.parse("2026-12-24T22:30:00.000Z");
    let prs = opts.openPrs ?? [];
    let shouldFail = opts.failPoll ?? false;
    const pushes: APush[] = [];

    const app = theApp({
      planDir: plan,
      approvalsFile: "yuri.json",
      who: { owner: "Yuri", lead: "lead" },
      stateDir: state,
      dbPath: opts.dbPath ?? join(state, "meander.sqlite"),
      rpID: "meander.example",
      origin: ORIGIN,
      pages: { dir: pages, publicFiles: new Set() },
      now: () => clock,
      send: async (p) => { pushes.push(p); },
      agentToken: TOKEN,
      gatesApproverLogin: opts.approverLogin,
      fetchGatesPrs: async () => {
        if (shouldFail) throw new Error("gh rate limit or network failure");
        return prs;
      },
    });
    app.readThePlan();
    app.readTheQuestions();
    app.readTheShipNow();

    return {
      app,
      plan,
      state,
      pushes,
      setClock: (ms: number) => { clock = ms; },
      setPrs: (next: GatesPrRaw[]) => { prs = next; },
      setFail: (v: boolean) => { shouldFail = v; },
    };
  }

  it("dedupes Web Push per head cycle across restarts, skips drafts, and auto-resolves on approve/close", async () => {
    const dbPath = join(mkDir("wait-db-"), "meander.sqlite");
    const planDir = mkDir("wait-p-");
    const stateDir = mkDir("wait-s-");
    writeFileSync(join(planDir, "tasks.json"), JSON.stringify([]));
    writeFileSync(join(planDir, "yuri.json"), JSON.stringify({ approved: [], paused: [], started: [], checked: [], declined: [] }));

    const pr153 = makePr({ number: 153, headRefOid: "1111111111111111111111111111111111111111" });
    const draft154 = makePr({ number: 154, isDraft: true, title: "WIP draft" });
    const h1 = setupApp({ dbPath, planDir, stateDir, openPrs: [pr153, draft154] });

    // Poll 1: PR #153 enters waiting + emits 1 push; draft #154 is ignored
    expect(await h1.app.syncGatesPrs()).toBe(true);
    expect(h1.app.view.gatesPrs.map((p) => p.number)).toEqual([153]);
    expect(h1.pushes).toHaveLength(1);
    expect(h1.pushes[0]!.url).toBe("https://github.com/TommosCRM/gates/pull/153");
    expect(h1.pushes[0]!.tag).toBe("gates-pr-153");

    // Poll 2: same PR & head -> NO duplicate push
    expect(await h1.app.syncGatesPrs()).toBe(false);
    expect(h1.pushes).toHaveLength(1);
    h1.app.db.close();

    // Restart Meander against same SQLite DB -> preloaded immediately and still NO duplicate push
    const h2 = setupApp({ dbPath, planDir, stateDir, openPrs: [pr153] });
    expect(h2.app.view.gatesPrs.map((p) => p.number)).toEqual([153]);
    expect(await h2.app.syncGatesPrs()).toBe(false);
    expect(h2.pushes).toHaveLength(0);

    // New head commit pushed -> emits 1 push for the new cycle
    h2.setPrs([makePr({ number: 153, headRefOid: "2222222222222222222222222222222222222222" })]);
    expect(await h2.app.syncGatesPrs()).toBe(true);
    expect(h2.pushes).toHaveLength(1);

    // Approved by YuriKovalov22 -> auto-resolved and removed from waiting view
    h2.setPrs([
      makePr({
        number: 153,
        headRefOid: "2222222222222222222222222222222222222222",
        latestReviews: [{ author: { login: "YuriKovalov22" }, state: "APPROVED", submittedAt: "2026-12-24T22:31:00Z" }],
      }),
    ]);
    expect(await h2.app.syncGatesPrs()).toBe(true);
    expect(h2.app.view.gatesPrs).toEqual([]);

    // Re-add #155 then close/merge (empty openPrs []) -> resolves #155 cleanly
    h2.setPrs([makePr({ number: 155, url: "https://github.com/TommosCRM/gates/pull/155" })]);
    await h2.app.syncGatesPrs();
    expect(h2.app.view.gatesPrs.map((p) => p.number)).toEqual([155]);
    h2.setPrs([]);
    await h2.app.syncGatesPrs();
    expect(h2.app.view.gatesPrs).toEqual([]);
    h2.app.db.close();
  });

  it("handles gh failures gracefully without crashing or wiping existing waiting PRs, recording stale/unread facts honestly", async () => {
    const t0 = Date.parse("2026-12-24T22:30:00.000Z");
    const h = setupApp({ dbPath: ":memory:", nowMs: t0, failPoll: true });
    // First poll fails -> unread fact + error message
    expect(await h.app.syncGatesPrs()).toBe(true);
    expect(h.app.view.gatesPrsError).toContain("gh rate limit");
    expect(h.app.db.listFacts(t0).find((f) => f.key === "github.gates_prs")?.status).toBe("unread");

    // Subsequent poll succeeds with PR #153 -> fresh fact, error cleared
    h.setFail(false);
    h.setPrs([makePr({ number: 153 })]);
    expect(await h.app.syncGatesPrs()).toBe(true);
    expect(h.app.view.gatesPrsError).toBe("");
    expect(h.app.view.gatesPrs).toHaveLength(1);
    expect(h.app.db.listFacts(t0).find((f) => f.key === "github.gates_prs")?.status).toBe("fresh");

    // Later transient failure -> keeps PR #153 visible and marks fact stale with error
    h.setFail(true);
    expect(await h.app.syncGatesPrs()).toBe(true);
    expect(h.app.view.gatesPrs).toHaveLength(1);
    expect(h.app.view.gatesPrsError).toContain("gh rate limit");
    expect(h.app.db.listFacts(t0).find((f) => f.key === "github.gates_prs")?.status).toBe("stale");
    h.app.db.close();
  });

  it("serves unified GET /api/waiting with auth, exact >2h stalled boundary, and all 4 waiting sources", async () => {
    const now = Date.parse("2026-12-24T22:00:00.000Z");
    const plan = mkDir("wait-all-plan-");
    const tasks = [
      // Covered by open question q-00000001 -> should NOT duplicate as separate ask item
      { id: "t-q", title: "Task with open question", status: "blocked", asks: ["Choose X?"], createdAt: "2026-12-24T18:00:00.000Z" },
      // Active ask with no open question yet -> appears as kind="ask", stalled (>2h)
      { id: "t-ask", title: "Task waiting on Yuri", status: "blocked", asks: ["Confirm API key?"], createdAt: "2026-12-24T19:00:00.000Z" },
      // Task waiting on another (Тойто) -> must NOT appear in Yuri's waiting list
      { id: "t-peer", title: "Peer task", status: "blocked", asks: ["Тойто: finish CI"], createdAt: "2026-12-24T17:00:00.000Z" },
    ];
    writeFileSync(join(plan, "tasks.json"), JSON.stringify(tasks));
    writeFileSync(join(plan, "yuri.json"), JSON.stringify({ approved: ["t-q", "t-ask"], paused: [], started: [], checked: [], declined: [] }));
    writeFileSync(
      join(plan, "questions.json"),
      JSON.stringify([
        {
          id: "q-00000001",
          at: new Date(now - STALL_MS).toISOString(), // exact 2h boundary -> stalled: true
          task: "t-q",
          header: "Выбор",
          question: "Берём X?",
          situation: ["Факт 1.", "Факт 2."],
          options: [
            { label: "Да (рекомендую)", description: "Меняет X." },
            { label: "Нет", description: "Оставляет Y." },
          ],
          state: "open",
        },
      ]),
    );
    const sn = aShipNowRequest(
      { repo: "TommosCRM/tommos", pr: 4246, sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", title: "Release Step 3", reason: "CI green" },
      now - 60_000, // 1 min -> stalled: false
    );
    writeFileSync(join(plan, "ship-now.json"), JSON.stringify([sn]));

    const prFresh = makePr({
      number: 156,
      title: "Just opened PR",
      url: "https://github.com/TommosCRM/gates/pull/156",
      createdAt: new Date(now - (STALL_MS - 1)).toISOString(), // 1ms under 2h -> stalled: false
    });
    const prStalled = makePr({
      number: 155,
      title: "Stalled gates PR",
      url: "https://github.com/TommosCRM/gates/pull/155",
      createdAt: new Date(now - 4 * 3600_000).toISOString(), // 4h -> stalled: true
    });

    const h = setupApp({ dbPath: ":memory:", planDir: plan, nowMs: now, openPrs: [prFresh, prStalled] });
    await h.app.syncGatesPrs();

    // Unauthenticated -> 401
    expect((await h.app.fetch(new Request(ORIGIN + "/api/waiting"))).status).toBe(401);

    // Bearer token -> 200
    const res = await h.app.fetch(new Request(ORIGIN + "/api/waiting", { headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      generatedAt: string;
      total: number;
      stalledCount: number;
      gatesPrsStatus: { status: string };
      items: Array<{ id: string; kind: string; ageMs: number; stalled: boolean; url: string; number?: number }>;
    };
    expect(body.ok).toBe(true);
    expect(body.generatedAt).toBe(new Date(now).toISOString());
    expect(body.gatesPrsStatus.status).toBe("fresh");
    expect(body.total).toBe(5); // 2 gates_pr + 1 ask + 1 question + 1 ship_now (t-q not duplicated, t-peer excluded)
    expect(body.stalledCount).toBe(3); // pr155 (3h), t-ask (3h), q-00000001 (2h)

    // Sorted oldest first
    expect(body.items.map((x) => x.id)).toEqual(["gates-pr:155", "ask:t-ask", "q-00000001", "gates-pr:156", sn.id]);
    expect(body.items.find((x) => x.id === "gates-pr:155")).toMatchObject({
      kind: "gates_pr",
      number: 155,
      url: "https://github.com/TommosCRM/gates/pull/155",
      ageMs: 4 * 3600_000,
      stalled: true,
    });
    expect(body.items.find((x) => x.id === "gates-pr:156")?.stalled).toBe(false);
    expect(body.items.find((x) => x.id === "q-00000001")?.url).toBe(`${ORIGIN}/?q=q-00000001`);
    expect(body.items.find((x) => x.id === sn.id)?.kind).toBe("ship_now");

    // Cookie auth works too
    const cookie = "plan_session=" + h.app.store.aSession(now);
    expect((await h.app.fetch(new Request(ORIGIN + "/api/waiting", { headers: { cookie } }))).status).toBe(200);
    h.app.db.close();
  });

  it("additive migration keeps task first_seen_at across replaceTasksFromJson", () => {
    const db = new MeanderDB(":memory:");
    const raw = [{ id: "t1", title: "T1", status: "blocked", asks: ["Check?"] }];
    const parsed = [{ id: "t1", title: "T1", status: "blocked" as const, note: "", source: "", explain: "", check: "", asks: ["Check?"], steps: [], prs: [], left: [] }];
    db.replaceTasksFromJson(raw, parsed, 10_000);
    db.replaceTasksFromJson(raw, parsed, 9_000_000);
    expect(db.getTaskFirstSeenMap().get("t1")).toBe(10_000);
    db.close();
  });
});

describe("UI waiting queue & anti-stall rendering", () => {
  it("renders gates PRs with clickable GitHub links and >2h stalled highlights across UI", async () => {
    type El = { innerHTML: string; click?: (e: unknown) => unknown; addEventListener: (k: string, f: (e: unknown) => unknown) => void; querySelector?: () => null; querySelectorAll?: () => [] };
    const el = (): El => ({ innerHTML: "", addEventListener(_, f) { this.click = f; } });
    const root = el(), asking = el(), shipNow = el();
    let stream: { onmessage?: (m: { data: string }) => void } = {};
    const g = globalThis as Record<string, unknown>;
    const saved = { document: g.document, window: g.window, navigator: g.navigator, EventSource: g.EventSource, setInterval: g.setInterval };
    Object.assign(g, {
      document: { getElementById: (id: string) => (id === "questions" ? asking : id === "ship-now" ? shipNow : root) },
      window: {},
      navigator: {},
      EventSource: class { constructor() { stream = this as typeof stream; } },
      setInterval: () => 0,
    });
    try {
      await import("../web/app.ts?waiting-ui" as string);

      const oldIso = new Date(Date.now() - 3 * 3600_000).toISOString();
      const freshIso = new Date(Date.now() - 10 * 60_000).toISOString();
      stream.onmessage!({
        data: JSON.stringify({
          tasks: [],
          words: { approved: [], paused: [], started: [], checked: [], declined: [] },
          live: { at: "", error: "", tasks: {} },
          error: "",
          conflicts: [],
          questions: [
            {
              id: "q-stalled",
              at: oldIso,
              task: "t1",
              title: "Stalled question",
              header: "H",
              question: "Yes or no?",
              situation: ["F1.", "F2."],
              options: [{ label: "Yes (рекомендую)", description: "D1" }, { label: "No", description: "D2" }],
            },
          ],
          shipNow: [
            {
              id: "sn-stalled",
              at: oldIso,
              repo: "TommosCRM/tommos",
              pr: 4246,
              sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
              title: "Old release",
              reason: "Check",
              kind: "ship_now",
            },
          ],
          gatesPrs: [
            {
              number: 155,
              repo: "TommosCRM/gates",
              title: "Stalled ruleset PR",
              url: "https://github.com/TommosCRM/gates/pull/155",
              author: "tommos-sessions-bot",
              headSha: "111",
              createdAt: oldIso,
              updatedAt: oldIso,
            },
            {
              number: 156,
              repo: "TommosCRM/gates",
              title: "Fresh ruleset PR",
              url: "https://github.com/TommosCRM/gates/pull/156",
              author: "tommos-sessions-bot",
              headSha: "222",
              createdAt: freshIso,
              updatedAt: freshIso,
            },
          ],
        }),
      });

      expect(root.innerHTML).toContain("Gates PR · Ждёт Approve (2)");
      expect(root.innerHTML).toContain('href="https://github.com/TommosCRM/gates/pull/155"');
      expect(root.innerHTML).toContain("Stalled ruleset PR");
      expect(root.innerHTML).toContain("waiting-row stalled");
      expect(root.innerHTML).toContain("Застряло &gt;2ч");
      expect(root.innerHTML).toContain("Ждёт Юрия 4");
      expect(root.innerHTML).toContain("Застряло &gt;2ч: 3");
      expect(asking.innerHTML).toContain("card question stalled");
      expect(asking.innerHTML).toContain("Застряло 3h (&gt;2ч)");
      expect(shipNow.innerHTML).toContain("card ship-now stalled");
      expect(shipNow.innerHTML).toContain("Застряло 3h (&gt;2ч)");
    } finally {
      Object.assign(g, saved);
    }
  });
});
