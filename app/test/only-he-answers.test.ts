import { beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SAY_AGAIN_MS, theApp } from "../src/server";
import type { APush } from "../src/push-rule";

// An answer to the lead's question is the owner's word: decisions are taken on it. Only his signed-in browser may give it.
const ORIGIN = "https://plan.example", TOKEN = "the-token-of-the-machine-1234567890";
const Q = {
  id: "q-0000000a", at: "2026-12-23T14:00:00.000Z", task: "a", header: "Счёт", question: "Что сделать со счётом?", situation: ["Пришёл счёт.", "Услуги нет."],
  options: [{ label: "Отклонить (рекомендую)", description: "Деньги не уходят." }, { label: "Оплатить", description: "Уходит 40 долларов." }], state: "open",
};
let app: ReturnType<typeof theApp>, plan: string, state: string, clock: number, pushes: APush[];
const anApp = () => theApp({ planDir: plan, approvalsFile: "approvals.json", who: { owner: "Alex", lead: "lead" }, stateDir: state, rpID: "plan.example", origin: ORIGIN, pages: { dir: plan, publicFiles: new Set() }, now: () => clock, send: async (p) => { pushes.push(p); }, agentToken: TOKEN });
const theFile = (...qs: unknown[]) => writeFileSync(join(plan, "questions.json"), JSON.stringify(qs));
const stands = () => JSON.parse(readFileSync(join(plan, "questions.json"), "utf8"));
const said = () => (existsSync(join(plan, "presses.jsonl")) ? readFileSync(join(plan, "presses.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).text as string) : []);
beforeEach(() => {
  plan = mkdtempSync(join(tmpdir(), "plan-"));
  state = mkdtempSync(join(tmpdir(), "state-"));
  clock = Date.parse("2026-12-23T14:52:00Z");
  pushes = [];
  writeFileSync(join(plan, "tasks.json"), JSON.stringify([{ id: "a", title: "Счёт за почту", status: "running", offScreen: true }]));
  theFile(Q);
  app = anApp();
  app.readThePlan();
  app.readTheQuestions();
});
const answer = (body: unknown, headers: Record<string, string>) => app.fetch(new Request(ORIGIN + "/api/answer", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", origin: ORIGIN, ...headers } }));
const his = () => ({ cookie: "plan_session=" + app.store.aSession(clock) });
const yes = { id: Q.id, label: "Оплатить" };
const take = (...args: string[]) => Bun.spawnSync(["node", join(import.meta.dir, "../../bin/meander-ask"), ...args], { env: { ...process.env, PLAN_DIR: plan, STATE_DIR: state } });

describe("who may answer", () => {
  it("the machine's bearer token is refused, alone and beside his session; nothing is written", async () => {
    const bearer = { authorization: "Bearer " + TOKEN };
    expect((await answer(yes, bearer)).status).toBe(401);
    expect((await answer(yes, { ...bearer, ...his() })).status).toBe(401);
    expect(stands()).toEqual([Q]);
    expect(said()).toEqual([]);
  });
  it("no session, a forged one and another site are refused; nothing is written", async () => {
    expect((await answer(yes, {})).status).toBe(401);
    expect((await answer(yes, { cookie: "plan_session=forged" })).status).toBe(401);
    expect((await answer(yes, { ...his(), origin: "https://evil.example" })).status).toBe(403);
    expect(stands()).toEqual([Q]);
  });
});

describe("an answer", () => {
  it("is written, signed and said to the lead at once, with the id, the question, the label and the hour in London", async () => {
    expect((await answer(yes, his())).status).toBe(200);
    expect(stands()[0]).toMatchObject({ ...Q, state: "answered", answer: "Оплатить", answeredAt: "2026-12-23T14:52:00.000Z" });
    expect(said()).toHaveLength(1);
    for (const part of [Q.id, Q.question, "«Оплатить»", "в 14:52 по Лондону", "--take " + Q.id]) expect(said()[0]).toContain(part);
    expect(app.view.questions).toEqual([]);
    expect(app.view.answered).toEqual([{ id: Q.id, question: Q.question, answer: "Оплатить", answeredAt: "2026-12-23T14:52:00.000Z" }]);
  });
  it("in his own words goes verbatim", async () => {
    const words = " Нет.\n<b>Спроси</b> «их» ";
    expect((await answer({ id: Q.id, words }, his())).status).toBe(200);
    expect(stands()[0]).toMatchObject({ answer: "Свой ответ", words });
    expect(said()[0]).toContain("дословно: «" + words + "»");
  });
  it("given twice changes nothing: the first stands and the second is told so", async () => {
    await answer(yes, his());
    const first = stands();
    clock += 60_000;
    const r = await answer({ id: Q.id, words: "Передумал" }, his());
    expect(r.status).toBe(409);
    expect((await r.json()).error).toContain("уже дан в 14:52: «Оплатить»");
    expect(stands()).toEqual(first);
    expect(said()).toHaveLength(1);
  });
  it("of a withdrawn question, of no question, with no such label, empty or too long is refused", async () => {
    const h = his();
    expect((await answer({ id: "q-ffffffff", label: "Оплатить" }, h)).status).toBe(404);
    expect((await answer({ id: Q.id, label: "Да" }, h)).status).toBe(400);
    expect((await answer({ id: Q.id, words: "  " }, h)).status).toBe(400);
    expect((await answer({ id: Q.id, words: "а".repeat(2001) }, h)).status).toBe(413);
    expect(stands()).toEqual([Q]);
    theFile({ ...Q, state: "withdrawn" });
    expect((await answer(yes, h)).status).toBe(409);
  });
});

describe("a false answer in the file", () => {
  it("is no answer: the question still waits for him, the app says so, and the command refuses it", async () => {
    theFile({ ...Q, state: "answered", answer: "Оплатить", answeredAt: "2026-12-23T14:50:00.000Z", sig: "bm8=", takenAt: "2026-12-23T14:51:00.000Z" });
    app.readTheQuestions();
    expect(app.view.questions.map((q) => q.id)).toEqual([Q.id]);
    expect(app.view.questionsError).toContain("без верной подписи");
    const p = take("--take", Q.id);
    expect([p.exitCode, p.stderr.toString()]).toEqual([1, expect.stringContaining("ПОДПИСЬ НЕ СХОДИТСЯ")]);
    expect((await answer(yes, his())).status).toBe(200);
    expect(take("--take", Q.id).stdout.toString()).toContain("Ответ в 14:52 по Лондону: Оплатить");
  });
  it("a true answer changed later, or its question changed, is refused", async () => {
    await answer(yes, his());
    const [q] = stands();
    for (const lie of [{ answer: Q.options[0]!.label }, { question: "Удалить всё?" }, { words: "да" }]) {
      theFile({ ...q, ...lie });
      expect(take("--take", Q.id).exitCode).toBe(1);
    }
  });
});

describe("nothing is lost and nothing repeats", () => {
  it("an answer no lead took is said again after ten minutes, also by an app that started again; a taken one is not", async () => {
    await answer(yes, his());
    clock += SAY_AGAIN_MS - 1;
    app.readTheQuestions();
    expect(said()).toHaveLength(1);
    clock += 1;
    app = anApp();
    app.readTheQuestions();
    app.readTheQuestions();
    expect(said()).toHaveLength(2);
    expect(take("--take", Q.id).exitCode).toBe(0);
    clock += SAY_AGAIN_MS;
    app.readTheQuestions();
    expect(said()).toHaveLength(2);
  });
  it("one push for one question, each at once, never again after a restart; it names the task and opens the question", () => {
    expect(pushes).toEqual([{ title: "Вопрос: Счёт за почту", body: Q.question, lines: [Q.question], url: "/?q=" + Q.id, tag: Q.id }]);
    theFile(Q, { ...Q, id: "q-0000000b" });
    app.readTheQuestions();
    expect(pushes.map((p) => p.tag)).toEqual([Q.id, "q-0000000b"]);
    app = anApp();
    app.readTheQuestions();
    expect(pushes).toHaveLength(2);
  });
  it("a file that cannot be read or an entry out of format is said on the screen, never drawn", () => {
    theFile(Q, { id: "q-0000000c", state: "open", question: "<img src=x>" });
    app.readTheQuestions();
    expect(app.view.questions).toHaveLength(1);
    expect(app.view.questionsError).toContain("1 не по формату");
    writeFileSync(join(plan, "questions.json"), "{");
    app.readTheQuestions();
    expect(app.view.questionsError).toContain("Вопросы не прочитаны");
  });
});
