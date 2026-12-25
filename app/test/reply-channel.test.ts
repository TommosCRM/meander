import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { theApp } from "../src/server";
import type { APush } from "../src/push-rule";
import { REPLY_MAX, asksBack, isHis, repliesOf, whyNotReply } from "../../daemon/questions.mjs";

// TOM-39: when Yuri's free-text reply contains a question (?), Meander shows it is waiting for an
// answer and displays the agent/lead's reply directly in the same thread/window on Пульт.
const ORIGIN = "https://plan.example";
const TOKEN = "reply-channel-machine-token-1234567890";
const Q = {
  id: "q-00000039",
  at: "2026-12-25T10:00:00.000Z",
  task: "t39",
  header: "Лимит",
  question: "Поднять лимит до 100?",
  situation: ["Сейчас лимит 50.", "Очередь растёт."],
  options: [
    { label: "Да (рекомендую)", description: "Очередь пойдёт быстрее." },
    { label: "Оставить 50", description: "Без изменений." },
  ],
  state: "open",
};

describe("question reply helpers", () => {
  it("detects free-text questions via '?' only on owner words", () => {
    expect(asksBack({ words: "Почему нельзя оставить 75?" })).toBe(true);
    expect(asksBack({ words: "А через Oracle? Или тут?" })).toBe(true);
    expect(asksBack({ words: "Оставь 50" })).toBe(false);
    expect(asksBack({ answer: "Да?" })).toBe(false);
    expect(asksBack({})).toBe(false);
  });

  it("validates reply text and sanitizes reply entries", () => {
    expect(whyNotReply("Потому что 75 хватит.")).toBeNull();
    expect(whyNotReply("")).toBeTruthy();
    expect(whyNotReply("   \n ")).toBeTruthy();
    expect(whyNotReply("я".repeat(REPLY_MAX + 1))).toBeTruthy();
    expect(
      repliesOf({
        replies: [
          { text: "Ок", at: "2026-12-25T10:05:00.000Z", by: "  лид  " },
          { text: "", at: "2026-12-25T10:06:00.000Z" },
          { text: "bad date", at: "not-a-date" },
          null,
          { text: "Второй ответ", at: "2026-12-25T10:07:00.000Z", by: "а".repeat(100) },
        ],
      }),
    ).toEqual([
      { text: "Ок", at: "2026-12-25T10:05:00.000Z", by: "лид" },
      { text: "Второй ответ", at: "2026-12-25T10:07:00.000Z", by: "а".repeat(60) },
    ]);
  });
});

describe("server API and CLI reply channel", () => {
  let app: ReturnType<typeof theApp>;
  let plan: string;
  let state: string;
  let clock: number;
  let pushes: APush[];

  const makeApp = () =>
    theApp({
      planDir: plan,
      approvalsFile: "approvals.json",
      who: { owner: "Yuri", lead: "lead" },
      stateDir: state,
      rpID: "plan.example",
      origin: ORIGIN,
      pages: { dir: plan, publicFiles: new Set() },
      now: () => clock,
      send: async (p) => {
        pushes.push(p);
      },
      agentToken: TOKEN,
    });

  const stands = () => JSON.parse(readFileSync(join(plan, "questions.json"), "utf8"));
  const said = () =>
    existsSync(join(plan, "presses.jsonl"))
      ? readFileSync(join(plan, "presses.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).text as string)
      : [];
  const his = () => ({ cookie: "plan_session=" + app.store.aSession(clock) });
  const bearer = () => ({ authorization: "Bearer " + TOKEN });
  const answer = (body: unknown) =>
    app.fetch(
      new Request(ORIGIN + "/api/answer", {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", origin: ORIGIN, ...his() },
      }),
    );
  const postReply = (id: string, body: unknown, headers: Record<string, string>) =>
    app.fetch(
      new Request(`${ORIGIN}/api/questions/${id}/reply`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", ...headers },
      }),
    );
  const cli = (args: string[], stdin = "") =>
    Bun.spawnSync(["node", join(import.meta.dir, "../../bin/meander-ask"), ...args], {
      stdin: Buffer.from(stdin),
      env: { ...process.env, PLAN_DIR: plan, STATE_DIR: state },
    });

  beforeEach(() => {
    plan = mkdtempSync(join(tmpdir(), "tom39-plan-"));
    state = mkdtempSync(join(tmpdir(), "tom39-state-"));
    clock = Date.parse("2026-12-25T10:10:00Z");
    pushes = [];
    writeFileSync(join(plan, "tasks.json"), JSON.stringify([{ id: "t39", title: "Лимит очереди", status: "running" }]));
    writeFileSync(join(plan, "questions.json"), JSON.stringify([Q]));
    app = makeApp();
    app.readThePlan();
    app.readTheQuestions();
  });

  afterEach(() => {
    rmSync(plan, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  it("marks Yuri's free-text question as waitingForReply and instructs the lead to use --reply", async () => {
    expect((await answer({ id: Q.id, words: "Почему именно 100, а не 75?" })).status).toBe(200);
    expect(app.view.questions).toEqual([]);
    expect(app.view.answered).toEqual([
      {
        id: Q.id,
        question: Q.question,
        answer: "Свой ответ",
        words: "Почему именно 100, а не 75?",
        answeredAt: "2026-12-25T10:10:00.000Z",
        waitingForReply: true,
      },
    ]);
    expect(said()[0]).toContain(`--reply ${Q.id}`);
  });

  it("does not mark non-question answers as waitingForReply", async () => {
    expect((await answer({ id: Q.id, words: "Ок, ставь 100" })).status).toBe(200);
    expect(app.view.answered[0]?.waitingForReply).toBeUndefined();
    expect(said()[0]).not.toContain("--reply");
  });

  it("enforces Bearer auth and validates reply route inputs", async () => {
    // Open question: Bearer auth rejected if missing or cookie-only; valid Bearer gets 409.
    expect((await postReply(Q.id, { text: "Ответ" }, {})).status).toBe(401);
    expect((await postReply(Q.id, { text: "Ответ" }, { origin: ORIGIN, ...his() })).status).toBe(401);
    expect((await postReply("%E0%A4%A", { text: "Ответ" }, bearer())).status).toBe(400);
    expect((await postReply("bad-id", { text: "Ответ" }, bearer())).status).toBe(400);
    expect((await postReply(Q.id, { text: "Ответ" }, bearer())).status).toBe(409);
    expect((await postReply("q-deadbeef", { text: "Ответ" }, bearer())).status).toBe(404);

    await answer({ id: Q.id, words: "Почему 100?" });
    expect((await postReply(Q.id, { text: "   " }, bearer())).status).toBe(400);
    expect((await postReply(Q.id, { text: "x".repeat(REPLY_MAX + 1) }, bearer())).status).toBe(413);
    expect((await postReply(Q.id, { text: "Ок", by: 123 }, bearer())).status).toBe(400);
    expect((await postReply(Q.id, { text: "Ок", by: "z".repeat(61) }, bearer())).status).toBe(400);

    // Forged answer cannot receive replies.
    writeFileSync(
      join(plan, "questions.json"),
      JSON.stringify([{ ...Q, state: "answered", answer: "Свой ответ", words: "Почему?", answeredAt: "2026-12-25T10:10:00.000Z", sig: "bm8=" }]),
    );
    expect((await postReply(Q.id, { text: "Ок" }, bearer())).status).toBe(409);
  });

  it("posts replies via HTTP API, preserves signature, clears waiting state, and pushes once per reply", async () => {
    await answer({ id: Q.id, words: "Почему именно 100?" });
    pushes.length = 0;

    clock += 5 * 60_000;
    const r = await postReply(Q.id, { text: "При 75 очередь снова упирается вечером.", by: "лид" }, bearer());
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.ok).toBe(true);
    expect(body.reply).toEqual({
      text: "При 75 очередь снова упирается вечером.",
      at: "2026-12-25T10:15:00.000Z",
      by: "лид",
    });

    // Signature on Yuri's original answer stays intact.
    const pub = readFileSync(join(state, "answers.pub"), "utf8");
    const [stored] = stands();
    expect(isHis(stored, pub)).toBe(true);

    expect(app.view.answered[0]?.waitingForReply).toBeUndefined();
    expect(app.view.answered[0]?.replies).toEqual([body.reply]);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ title: "Ответ: Лимит очереди", url: "/?q=" + Q.id });

    // Restart and re-read do not duplicate the push.
    app = makeApp();
    app.readThePlan();
    app.readTheQuestions();
    expect(pushes).toHaveLength(1);

    // Follow-up reply appends cleanly to the same thread and sends one new push.
    clock += 60_000;
    expect((await postReply(Q.id, { text: "Если хочешь, начнём с 80." }, bearer())).status).toBe(200);
    expect(app.view.answered[0]?.replies).toHaveLength(2);
    expect(pushes).toHaveLength(2);
    expect(app.db.listEvents(10).some((e) => e.kind === "reply" && e.task_id === "t39")).toBe(true);
  });

  it("supports meander-ask --list / --take / --reply end-to-end and surfaces CLI replies via readTheQuestions", async () => {
    await answer({ id: Q.id, words: "Сколько это займёт?" });
    pushes.length = 0;

    // --take includes the --reply hint while no reply exists.
    const taken = cli(["--take", Q.id]);
    expect(taken.exitCode).toBe(0);
    expect(taken.stdout.toString()).toContain(`meander-ask --reply ${Q.id}`);

    // Even after --take sets takenAt, --list keeps showing the pending question for the lead.
    expect(cli(["--list"]).stdout.toString()).toContain(`${Q.id}  ждёт ответа лида`);

    // Empty reply is rejected.
    expect(cli(["--reply", Q.id], "   ").exitCode).toBe(1);

    // Reply via stdin succeeds and removes the question from --list.
    const rep = cli(["--reply", Q.id, "--by", "agent"], "Около 15 минут.");
    expect(rep.exitCode).toBe(0);
    expect(rep.stdout.toString()).toContain(`ответ записан: ${Q.id}`);
    expect(cli(["--list"]).stdout.toString().trim()).toBe("вопросов нет");

    // Inline --text also works.
    expect(cli(["--reply", Q.id, "--text", "Готово к запуску."]).exitCode).toBe(0);

    // Server picks up CLI replies on the next poll, clears waiting, and notifies once.
    expect(app.readTheQuestions()).toBe(true);
    expect(app.view.answered[0]?.waitingForReply).toBeUndefined();
    expect(app.view.answered[0]?.replies?.map((x) => x.text)).toEqual(["Около 15 минут.", "Готово к запуску."]);
    expect(pushes).toHaveLength(2);
    expect(cli(["--take", Q.id]).stdout.toString()).not.toContain("--reply");
  });

  it("keeps recently replied threads at the top of answered list", async () => {
    const q2 = { ...Q, id: "q-00000040", at: "2026-12-25T10:01:00.000Z", question: "Второй вопрос?" };
    writeFileSync(join(plan, "questions.json"), JSON.stringify([Q, q2]));
    app.readTheQuestions();
    await answer({ id: Q.id, words: "Почему 100?" });
    clock += 60_000;
    await answer({ id: q2.id, label: "Да (рекомендую)" });
    expect(app.view.answered.map((a) => a.id)).toEqual([q2.id, Q.id]);

    clock += 60_000;
    await postReply(Q.id, { text: "Ответ на первый." }, bearer());
    expect(app.view.answered.map((a) => a.id)).toEqual([Q.id, q2.id]);
  });
});

// UI tests for Пульт thread waiting & reply rendering (web/app.ts against minimal DOM stand-in).
type El = { innerHTML: string; click?: (e: unknown) => unknown; onclick?: (e: unknown) => unknown; oninput?: (e: unknown) => unknown; addEventListener: (k: string, f: (e: unknown) => unknown) => void };
const el = (): El => ({ innerHTML: "", addEventListener(_, f) { this.click = f; } });
const root = el();
const asking = el();
let stream: { onmessage?: (m: { data: string }) => void } = {};
let swListener: ((e: { data?: { question?: string } }) => void) | null = null;
const g = globalThis as Record<string, unknown>;
const kept = { fetch: g.fetch, setInterval: g.setInterval };
Object.assign(g, {
  document: { getElementById: (id: string) => (id === "questions" ? asking : root) },
  window: {},
  navigator: {
    serviceWorker: {
      register: async () => ({}),
      addEventListener: (_: string, f: (e: { data?: { question?: string } }) => void) => {
        swListener = f;
      },
    },
  },
  EventSource: class {
    constructor() {
      stream = this as typeof stream;
    }
  },
  setInterval: () => 0,
});
await import("../web/app.ts?reply-channel" as string);
g.setInterval = kept.setInterval;

const look = (answered: unknown[]) =>
  stream.onmessage!({
    data: JSON.stringify({
      tasks: [],
      words: { approved: [], paused: [], started: [], checked: [], declined: [] },
      live: { at: "", error: "", tasks: {} },
      error: "",
      conflicts: [],
      questions: [],
      answered,
    }),
  });

describe("Пульт UI reply channel", () => {
  it("shows a waiting notice in the same thread while no reply has arrived, without inflating Ждёт Юрия", () => {
    look([
      {
        id: "q-00000039",
        question: "Поднять лимит до 100?",
        answer: "Свой ответ",
        words: "Почему именно 100?",
        answeredAt: "2026-12-25T10:10:00.000Z",
        waitingForReply: true,
      },
    ]);
    const h = root.innerHTML;
    expect(h).toContain("thread-waiting");
    expect(h).toContain("Ждём ответа");
    expect(h).toContain("ответ появится здесь");
    expect(h).toContain("Почему именно 100?");
    expect(h).toContain('<details class="fold" open data-fold="answered">');
    expect(h).not.toContain("Ждёт Юрия");
  });

  it("renders the reply in the same thread with London hour, author, and XSS escaping", () => {
    look([
      {
        id: "q-00000039",
        question: "Поднять лимит до 100?",
        answer: "Свой ответ",
        words: "Почему именно 100?",
        answeredAt: "2026-07-25T10:10:00.000Z",
        replies: [
          {
            text: "Потому что <script>alert(1)</script>\nи очередь растёт.",
            at: "2026-07-25T10:15:00.000Z",
            by: "лид <b>",
          },
        ],
      },
    ]);
    const h = root.innerHTML;
    expect(h).toContain("thread-replied");
    expect(h).not.toContain("Ждём ответа");
    expect(h).toContain("11:15 · лид &lt;b&gt;");
    expect(h).toContain("Потому что &lt;script&gt;alert(1)&lt;/script&gt;\nи очередь растёт.");
    expect(h).not.toContain("<script>");
  });

  it("switching to an answered thread via push notification returns to Пульт", async () => {
    await root.click!({ target: { closest: () => ({ dataset: { act: "tab", id: "feed" } }) } });
    expect(root.innerHTML).toContain("Лента событий");
    swListener?.({ data: { question: "q-00000039" } });
    expect(root.innerHTML).toContain("Отвечено (1)");
    expect(root.innerHTML).toContain("thread-replied");
  });
});

afterAll(() => {
  Object.assign(g, kept);
});
