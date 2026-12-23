import { beforeEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { theWordsDir } from "../src/config";
import { theApp } from "../src/server";
import { aDeskQuestion, isHis } from "../../daemon/questions.mjs";

// An answer from the phone stands in the store of the owner's own words, once, beside what he typed and picked at the desk.
const ORIGIN = "https://plan.example", DAY = "2026-12-23.jsonl";
const Q = {
  id: "q-0000000a", at: "2026-12-23T14:00:00.000Z", task: "a", header: "Счёт", question: "Что сделать со счётом?", situation: ["Пришёл счёт.", "Услуги нет."],
  options: [{ label: "Отклонить (рекомендую)", description: "Деньги не уходят." }, { label: "Оплатить", description: "Уходит 40 долларов." }], state: "open",
};
const DESK = { ...aDeskQuestion({ task: "a", header: "Письма", question: "Три письма.\n\nСобираем в одну?", options: Q.options }, Date.parse(Q.at)), id: "q-0000000b" };
let app: ReturnType<typeof theApp>, plan: string, words: string, state: string;
const anApp = (wordsDir?: string, repo: string | undefined = "org/plan") => theApp({ planDir: plan, approvalsFile: "approvals.json", who: { owner: "Alex", lead: "lead" }, stateDir: state, rpID: "plan.example", origin: ORIGIN, pages: { dir: plan, publicFiles: new Set() }, now: () => Date.parse("2026-12-23T14:52:07.123Z"), wordsDir, repo });
beforeEach(() => {
  [plan, words, state] = ["plan-", "words-", "state-"].map((d) => mkdtempSync(join(tmpdir(), d))) as [string, string, string];
  writeFileSync(join(plan, "tasks.json"), JSON.stringify([{ id: "a", title: "A" }]));
  writeFileSync(join(plan, "questions.json"), JSON.stringify([Q, DESK]));
  app = anApp(words);
});
const answer = (body: unknown, headers: Record<string, string> = { cookie: "plan_session=" + app.store.aSession(Date.parse("2026-12-23T14:52:07Z")) }) =>
  app.fetch(new Request(ORIGIN + "/api/answer", { method: "POST", body: JSON.stringify(body), headers: { origin: ORIGIN, ...headers } }));
const lines = () => (existsSync(join(words, DAY)) ? readFileSync(join(words, DAY), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l)) : []);
const KEEP = join(import.meta.dir, "../../daemon/keep-his-answer.py");

it("an answer of either way leaves one line: numbered after the lines that stand, in the shape of a pick, provable by its signature", async () => {
  const before = '{"id": "2026-12-23#0001", "kind": "typed"}\n';
  writeFileSync(join(words, DAY), before);
  const own = " Нет.\n<b>Спроси</b> «их» ";
  expect((await answer({ id: Q.id, words: own })).status).toBe(200);
  expect((await answer({ id: DESK.id, label: "Оплатить" })).status).toBe(200);
  expect(readFileSync(join(words, DAY), "utf8").startsWith(before)).toBe(true);
  const [, a, b, ...rest] = lines(), pub = readFileSync(join(state, "answers.pub"), "utf8");
  expect(rest).toEqual([]);
  const questions = [{ question: Q.question, header: Q.header, options: Q.options, multiSelect: false }];
  expect(a).toMatchObject({ id: "2026-12-23#0002", at: "2026-12-23T14:52:07Z", kind: "phone", machine: false, questions, answer: { questions, answers: { [Q.question]: own }, annotations: {} } });
  expect(a.phone).toMatchObject({ id: Q.id, words: own });
  expect(b).toMatchObject({ id: "2026-12-23#0003", kind: "phone", answer: { answers: { [DESK.question]: "Оплатить" } }, phone: { id: DESK.id, desk: true } });
  for (const x of [a, b]) {
    expect(isHis(x.phone, pub)).toBe(true);
    expect(isHis({ ...x.phone, answer: "Да" }, pub)).toBe(false);
  }
});

it("the signature covers the project of the plan, from the config and never from the file; an answer signed before the field stays true", async () => {
  const at = () => JSON.parse(readFileSync(join(plan, "questions.json"), "utf8"));
  writeFileSync(join(plan, "questions.json"), JSON.stringify([{ ...Q, project: "org/other" }, { ...DESK, project: "org/other" }]));
  expect((await answer({ id: Q.id, label: "Оплатить" })).status).toBe(200);
  const pub = readFileSync(join(state, "answers.pub"), "utf8"), [q] = at();
  expect(q.project).toBe("org/plan");
  expect(lines()[0].phone.project).toBe("org/plan");
  expect(isHis(q, pub)).toBe(true);
  expect(isHis({ ...q, project: "org/other" }, pub)).toBe(false);
  expect(isHis({ ...q, project: undefined }, pub)).toBe(false);
  app = anApp(words, "");
  expect((await answer({ id: DESK.id, label: "Оплатить" })).status).toBe(200);
  const [, old] = at();
  expect("project" in old).toBe(false);
  expect(isHis(old, pub)).toBe(true);
  expect(isHis({ ...old, project: "org/plan" }, pub)).toBe(false);
});

it("the same answer twice leaves one line, also when it is handed to the store twice", async () => {
  expect((await answer({ id: Q.id, label: "Оплатить" })).status).toBe(200);
  expect((await answer({ id: Q.id, label: "Оплатить" })).status).toBe(409);
  expect(lines()).toHaveLength(1);
  const { id: _, ...again } = lines()[0];
  expect(Bun.spawnSync(["python3", KEEP, words], { stdin: Buffer.from(JSON.stringify(again)) }).exitCode).toBe(0);
  expect(lines()).toHaveLength(1);
});

it("an unsigned answer leaves none: not his session, or a false one written into the file", async () => {
  expect((await answer({ id: Q.id, label: "Оплатить" }, {})).status).toBe(401);
  writeFileSync(join(plan, "questions.json"), JSON.stringify([{ ...Q, state: "answered", answer: "Оплатить", answeredAt: Q.at, sig: "bm8=" }]));
  app.readThePlan();
  app.readTheQuestions();
  await Bun.sleep(300);
  expect(readdirSync(words)).toEqual([]);
});

it("many writers at once: every line stands, each with its own number", async () => {
  const all = Array.from({ length: 12 }, (_, i) => Bun.spawn(["python3", KEEP, words], { stdin: Buffer.from(JSON.stringify({ at: "2026-12-23T14:52:07Z", kind: "phone", phone: { id: "q-" + i, sig: "s" + i } })) }).exited);
  expect(await Promise.all(all)).toEqual(all.map(() => 0));
  expect(lines().map((l) => l.id)).toEqual(all.map((_, i) => "2026-12-23#" + String(i + 1).padStart(4, "0")));
});

it("a store that cannot be written: the answer counts, the log says it", async () => {
  const said: string[] = [], real = console.error;
  console.error = (...a: unknown[]) => { said.push(a.join(" ")); };
  try {
    mkdirSync(join(words, DAY));
    expect((await answer({ id: Q.id, label: "Оплатить" })).status).toBe(200);
    app = anApp(join(words, "no-such-folder"));
    expect((await answer({ id: DESK.id, label: "Оплатить" })).status).toBe(200);
  } finally { console.error = real; }
  expect(said.filter((s) => s.startsWith("[words] not kept: "))).toHaveLength(2);
  expect(said.join()).toContain(Q.id);
  expect(existsSync(join(words, "no-such-folder"))).toBe(false);
  expect(JSON.parse(readFileSync(join(plan, "questions.json"), "utf8")).map((q: { state: string }) => q.state)).toEqual(["answered", "answered"]);
});

it("no path means no line, and a copy of the app on another plan has no path", async () => {
  app = anApp();
  expect((await answer({ id: Q.id, label: "Оплатить" })).status).toBe(200);
  expect(readdirSync(words)).toEqual([]);
  expect(theWordsDir({ wordsDir: words }, {})).toBe(words);
  expect(theWordsDir({}, {})).toBeUndefined();
  expect(theWordsDir({ wordsDir: words }, { PLAN_DIR: plan })).toBeUndefined();
});
