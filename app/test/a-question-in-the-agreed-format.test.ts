import { beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { whyNot } from "../../daemon/questions.mjs";

const good = {
  task: "a", header: "Счёт", question: "Что сделать со счётом?",
  situation: ["Пришёл счёт на 40 долларов.", "Он за услугу, которой у нас нет."],
  options: [{ label: "Отклонить (рекомендую)", description: "Деньги не уходят." }, { label: "Оплатить", description: "Уходит 40 долларов." }],
};
const but = (over: Record<string, unknown>) => ({ ...good, ...over });

describe("the agreed format", () => {
  it("a question in the format passes, and one with a clause passes with what he decided before", () => {
    expect(whyNot(good)).toBeNull();
    expect(whyNot(but({ question: "Записать LEGAL-03.2?", before: "11 декабря: «да»", was: "Old text.", now: "New text." }))).toBeNull();
    expect(whyNot(but({ question: "Что ответить на «Готовы?»?" }))).toBeNull();
  });
  const options = good.options;
  it.each([
    ["two questions", [good, good], /один вопрос/],
    ["two question marks", but({ question: "Платить? Или нет?" }), /один вопрос/],
    ["no situation", but({ situation: undefined }), /ситуаци/],
    ["one fact only", but({ situation: ["Пришёл счёт."] }), /ситуаци/],
    ["English", but({ question: "Pay the invoice?" }), /по-русски/],
    ["one option", but({ options: options.slice(0, 1) }), /от двух до четырёх/],
    ["five options", but({ options: [...options, { label: "3", description: "а" }, { label: "4", description: "а" }, { label: "5", description: "а" }] }), /от двух до четырёх/],
    ["an option that does not say what it changes", but({ options: [options[0], { label: "Оплатить" }] }), /меняет/],
    ["the first is not the recommended one", but({ options: [options[1], options[0]] }), /рекомендую/],
    ["was with no now", but({ was: "Было." }), /вместе/],
    ["a clause with no earlier decision", but({ situation: ["Пункт LEGAL-03.2 молчит.", "Письмо ждёт."] }), /Ты решал раньше/],
    ["a field that is misspelled", but({ decided: "да" }), /нет такого поля/],
    ["a question with no end", but({ question: "а".repeat(500) + "?" }), /слишком длинно/],
  ])("refuses %s, with its reason", (_, q, why) => { expect(whyNot(q)).toMatch(why as RegExp); });

  const hook = "/home/claude/bin/a-question-goes-through-the-window.py";
  it.skipIf(!existsSync(hook))("the window's own hook judges the same questions the same way", () => {
    const judged = (q: typeof good) => Bun.spawnSync(["python3", hook], { stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", tool_input: { questions: [{ question: [...q.situation, q.question].join(" "), options: q.options }] } })) }).stdout.toString();
    expect(judged(good)).toBe("");
    expect(judged(but({ options: [options[1], options[0]] }) as typeof good)).toContain("deny");
    expect(judged(but({ situation: [] }) as typeof good)).toContain("deny");
  });
});

describe("the command", () => {
  let plan: string;
  beforeEach(() => { plan = mkdtempSync(join(tmpdir(), "plan-")); writeFileSync(join(plan, "tasks.json"), JSON.stringify([{ id: "a", title: "A" }])); });
  const run = (args: string[], stdin = "") => {
    const p = Bun.spawnSync(["node", join(import.meta.dir, "../../bin/meander-ask"), ...args], { stdin: Buffer.from(stdin), env: { ...process.env, PLAN_DIR: plan, STATE_DIR: plan } });
    return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
  };
  const all = () => JSON.parse(readFileSync(join(plan, "questions.json"), "utf8"));
  it("writes a good question and prints its id; refuses a bad one and one of no task, and writes nothing", () => {
    const bad = run([], JSON.stringify(but({ situation: [] })));
    expect([bad.code, bad.err]).toEqual([1, expect.stringContaining("ситуаци")]);
    expect(run([], JSON.stringify(but({ task: "nope" }))).err).toContain("нет такой задачи");
    expect(existsSync(join(plan, "questions.json"))).toBe(false);
    const r = run([], JSON.stringify(good));
    expect(r.code).toBe(0);
    expect(all()).toEqual([{ ...good, id: r.out, at: expect.any(String), state: "open" }]);
    expect(run(["--list"]).out).toContain(r.out + "  ждёт ответа");
    expect(run(["--withdraw", r.out]).code).toBe(0);
    expect(all()[0].state).toBe("withdrawn");
    expect(run(["--list"]).out).toBe("вопросов нет");
  });
  it("two commands at once lose no question", async () => {
    const one = () => Bun.spawn(["node", join(import.meta.dir, "../../bin/meander-ask")], { stdin: Buffer.from(JSON.stringify(good)), stdout: "ignore", env: { ...process.env, PLAN_DIR: plan } }).exited;
    expect(await Promise.all([one(), one(), one()])).toEqual([0, 0, 0]);
    expect(all()).toHaveLength(3);
  });
});
