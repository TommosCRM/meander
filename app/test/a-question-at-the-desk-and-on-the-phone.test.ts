import { beforeEach, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SAY_AGAIN_MS, theApp } from "../src/server";
import type { APush } from "../src/push-rule";

// The window's question on the phone (Yura, 23 Dec 2026): the command `meander-ask --desk` that the mod runs, against the app.
const ORIGIN = "https://plan.example", ASK = join(import.meta.dir, "../../bin/meander-ask");
const Q = { task: "a", header: "Письма", question: "Пришли три письма.\n\nБыло: «Готовы?»\n\nСобираем в одну карточку?", multiSelect: false, options: [{ label: "Да (рекомендую)", description: "Одна." }, { label: "Нет ", description: "Три." }] };
let app: ReturnType<typeof theApp>, plan: string, state: string, clock: number, pushes: APush[];
beforeEach(() => {
  plan = mkdtempSync(join(tmpdir(), "plan-"));
  state = mkdtempSync(join(tmpdir(), "state-"));
  clock = Date.now();
  pushes = [];
  writeFileSync(join(plan, "tasks.json"), JSON.stringify([{ id: "a", title: "A" }]));
  app = theApp({ planDir: plan, approvalsFile: "approvals.json", who: { owner: "Alex", lead: "lead" }, stateDir: state, rpID: "plan.example", origin: ORIGIN, pages: { dir: plan, publicFiles: new Set() }, now: () => clock, send: async (p) => { pushes.push(p); } });
  app.readThePlan();
});
const FILE = () => join(plan, "questions.json");
const stands = () => (existsSync(FILE()) ? JSON.parse(readFileSync(FILE(), "utf8")) : []);
const env = () => ({ ...process.env, PLAN_DIR: plan, STATE_DIR: state });
const run = (...args: string[]) => Bun.spawnSync(["node", ASK, ...args], { env: env() });
const desk = (q: unknown = Q) => Bun.spawn(["node", ASK, "--desk"], { stdin: Buffer.from(JSON.stringify(q)), stdout: "pipe", stderr: "pipe", env: env() });
const until = async (is: () => boolean) => { for (let i = 0; i < 300 && !is(); i++) await Bun.sleep(10); };
const answer = (body: unknown) => app.fetch(new Request(ORIGIN + "/api/answer", { method: "POST", body: JSON.stringify(body), headers: { origin: ORIGIN, cookie: "plan_session=" + app.store.aSession(clock) } }));

it("stands on the phone whole, and his answer comes back letter for letter, taken, with no line to the lead", async () => {
  const p = desk();
  await until(() => stands().length > 0);
  app.readTheQuestions();
  const [q] = app.view.questions;
  expect(q).toMatchObject({ question: Q.question, desk: true, title: "A" });
  expect(pushes[0]!.body).toBe("Собираем в одну карточку?");
  expect((await answer({ id: q!.id, label: "Нет " })).status).toBe(200);
  expect(await new Response(p.stdout).text()).toBe(q!.id + "\n" + JSON.stringify({ answer: "Нет " }) + "\n");
  expect(app.view.answered[0]!.question).toBe("Собираем в одну карточку?");
  clock += SAY_AGAIN_MS;
  app.readTheQuestions();
  expect(existsSync(join(plan, "presses.jsonl"))).toBe(false);
});

it("a false answer in the file is not handed to the window", async () => {
  const p = desk();
  await until(() => stands().length > 0);
  const [q] = stands();
  writeFileSync(FILE(), JSON.stringify([{ ...q, state: "answered", answer: "Нет ", answeredAt: new Date().toISOString(), sig: "bm8=" }]));
  await Bun.sleep(1200);
  expect(p.exitCode).toBeNull();
  p.kill();
  await p.exited;
  expect(await new Response(p.stdout).text()).toBe(q.id + "\n");
});

it("answered at the desk, or stopped, it leaves the phone; a tap after that is told so", async () => {
  const p = desk();
  await until(() => stands().length > 0);
  const { id } = stands()[0];
  expect(run("--withdraw", id).exitCode).toBe(0);
  expect(await p.exited).toBe(0);
  expect((await answer({ id, label: "Нет " })).status).toBe(409);
  const again = desk();
  await until(() => stands().length > 1);
  again.kill();
  await again.exited;
  expect(stands().map((q: { state: string }) => q.state)).toEqual(["withdrawn", "withdrawn"]);
});

it("an answer whose window is gone is said to the lead", async () => {
  const p = desk();
  await until(() => stands().length > 0);
  p.kill("SIGKILL");
  await p.exited;
  await answer({ id: stands()[0].id, words: "Сам" });
  expect(existsSync(join(plan, "presses.jsonl"))).toBe(false);
  clock += SAY_AGAIN_MS;
  app.readTheQuestions();
  expect(readFileSync(join(plan, "presses.jsonl"), "utf8")).toContain("дословно: «Сам»");
});

it.each([[{ multiSelect: true }, "выбор одного"], [{ task: "nope" }, "нет такой задачи"], [{ options: Q.options.map((o) => ({ ...o, preview: "x" })) }, "образец"]])("what the phone cannot show stays at the desk: %j", async (over, why) => {
  const p = desk({ ...Q, ...over });
  expect(await p.exited).toBe(1);
  expect(await new Response(p.stderr).text()).toContain(why);
  expect(stands()).toEqual([]);
});
