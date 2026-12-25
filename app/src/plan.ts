/**
 * The plan as the pane «План Tommos» reads it, and the writes of its presses, ported word for word from the pane
 * (pane/hooks/register.tsx). Pure: the server reads the files and hands their text here.
 */

import { hisWaitOf, isHisAsk, whomAnAskWaitsFor } from "../../daemon/asks.mjs";

export type Status = "new" | "running" | "blocked" | "done";
export type Step = { label: string; done: boolean; runs: boolean; red: boolean; waits?: boolean; unproven?: boolean; unread?: boolean; hand?: boolean };
export type TaskPlan = { at: string; labels: string[] };
export type Task = { id: string; title: string; status: Status; note: string; source: string; explain: string; check: string; asks: string[]; steps: Step[]; prs: number[]; left: string[]; plan?: TaskPlan };
export type Words = { approved: string[]; paused: string[]; started: string[]; checked: string[]; declined: string[] };
export type Act = { text: string; since: string };
export type LiveTask = { working: boolean; now: Act[]; waits: Act[]; steps: Step[]; line?: string; nag?: boolean };
export type Box = { at: string; busy1: number; busy3: number; load: number; cores: number; verdict: string; stopped: { task: string; title: string; since: string; why?: string }[] };
export type Oracle = { at: string; ok: boolean; load: number | null; cores: number; slots: number; slotsBusy: number; gatesRunning?: boolean; error?: string | null };
export type Live = { at: string; error: string; tasks: Record<string, LiveTask>; box?: Box; oracle?: Oracle };

/** A question of the lead, one entry of questions.json (daemon/questions.mjs). */
export type AnOption = { label: string; description: string };
export type QuestionReply = { text: string; at: string; by?: string };
export type FileQuestion = {
  id: string; at: string; task: string; header: string; question: string; situation: string[]; before?: string; was?: string; now?: string; options: AnOption[];
  state: "open" | "answered" | "withdrawn"; answer?: string; words?: string; answeredAt?: string; takenAt?: string; sig?: string;
  /** It stands in the window at the desk too: its whole text is in `question`. */
  desk?: boolean;
  /** The project whose plan asked (the config's `repo`), written and signed by the app with the answer. */
  project?: string;
  /** Replies posted back into the same question thread (not part of the owner's Ed25519 signature). */
  replies?: QuestionReply[];
};
export type AskedQuestion = Pick<FileQuestion, "id" | "at" | "task" | "header" | "question" | "situation" | "before" | "was" | "now" | "options" | "desk"> & { title: string };
export type AnsweredQuestion = { id: string; question: string; answer: string; words?: string; answeredAt: string; replies?: QuestionReply[]; waitingForReply?: boolean };

const STATUSES: readonly string[] = ["new", "running", "blocked", "done"];
const aText = (v: unknown): string => (typeof v === "string" ? v : "");
// An ask is a string or {text, proof?, doneAt?}; one with a doneAt (closed by its proof) is not waiting and not shown.
const openAskTexts = (v: unknown): string[] => (Array.isArray(v) ? v : []).flatMap((x) => { const o = typeof x === "object" && x !== null ? (x as Record<string, unknown>) : null; const s = typeof x === "string" ? x : o && typeof o.text === "string" ? o.text : ""; return s.trim() && !o?.doneAt ? [s] : []; });
const aList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

export function stepsOf(v: unknown): Step[] {
  if (!Array.isArray(v)) return [];
  return v.map((s) => ({ label: aText(rec(s).label), done: rec(s).done === true, runs: rec(s).runs === true, red: rec(s).red === true, waits: rec(s).waits === true, unproven: rec(s).unproven === true, unread: rec(s).unread === true, hand: rec(s).hand === true })).filter((s) => s.label !== "");
}

export function planOf(v: unknown): TaskPlan | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = rec(v);
  const at = aText(r.at).trim();
  if (!at || !Array.isArray(r.labels)) return undefined;
  return { at, labels: r.labels.filter((x): x is string => typeof x === "string" && x !== "") };
}

export function planLabelsMatch(plan: TaskPlan, steps: Step[]): { ok: true } | { ok: false; error: string } {
  const planned = plan.labels;
  const actual = steps.map((s) => s.label);
  if (planned.length !== actual.length || planned.some((l, i) => l !== actual[i])) {
    return {
      ok: false,
      error: `PLAN CHANGED: expected ${planned.length} step(s) [${planned.join(" | ")}], got ${actual.length} [${actual.join(" | ")}]`,
    };
  }
  return { ok: true };
}

/** The count of a task's bar: done of the steps the record could read; the steps not read and those marked done by hand with no proof stand apart, in words. */
export function barOf(steps: Step[], plan?: TaskPlan): string {
  const scoped = plan ? steps.filter((s) => plan.labels.includes(s.label)) : steps;
  const unread = scoped.filter((s) => s.unread).length, hand = scoped.filter((s) => s.hand).length;
  const total = plan ? plan.labels.length - unread : scoped.length - unread;
  return scoped.filter((s) => s.done).length + "/" + total + (unread ? " · " + unread + " не прочитано" : "") + (hand ? " · " + hand + " рукой" : "");
}

export function tasksOf(text: string): Task[] {
  const all = JSON.parse(text) as unknown;
  if (!Array.isArray(all)) throw new Error("tasks.json не список");
  // Yura, 8 Dec 14:52: a task with offScreen is not shown (the window and the phone alike).
  return all.filter((t) => !rec(t).offScreen).map((t) => {
    const r = rec(t);
    const status = STATUSES.includes(aText(r.status)) ? (aText(r.status) as Status) : "new";
    const plan = planOf(r.plan);
    return { id: aText(r.id), title: aText(r.title), status, note: aText(r.note), source: aText(r.source), explain: aText(r.explain), check: aText(r.check), asks: openAskTexts(r.asks), steps: stepsOf(r.steps), prs: Array.isArray(r.prs) ? r.prs.filter((n): n is number => typeof n === "number") : [], left: aList(r.left), ...(plan ? { plan } : {}) };
  });
}

export function approvalsOf(text: string): Words {
  const r = rec(JSON.parse(text));
  return { approved: aList(r.approved), paused: aList(r.paused), started: aList(r.started), checked: aList(r.checked), declined: aList(r.declined) };
}

const actsOf = (v: unknown): Act[] => (Array.isArray(v) ? v.map((a) => ({ text: aText(rec(a).text), since: aText(rec(a).since) })) : []);
export function boxOf(v: unknown): Box | undefined {
  if (!v || typeof v !== "object") return undefined;
  const b = rec(v);
  return { at: aText(b.at), busy1: Number(b.busy1) || 0, busy3: Number(b.busy3) || 0, load: Number(b.load) || 0, cores: Number(b.cores) || 0, verdict: aText(b.verdict),
    stopped: Array.isArray(b.stopped) ? b.stopped.map((s) => ({ task: aText(rec(s).task), title: aText(rec(s).title), since: aText(rec(s).since), ...(typeof rec(s).why === "string" ? { why: aText(rec(s).why) } : {}) })) : [] };
}
/** Oracle, the second server (Yura 18 Dec 20:52; integrated directly in Meander v2). */
export function oracleOf(v: unknown): Oracle | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = rec(v);
  return {
    at: aText(o.at),
    ok: o.ok === true,
    load: typeof o.load === "number" ? o.load : null,
    cores: Number(o.cores) || 4,
    slots: Number(o.slots) || 1,
    slotsBusy: Number(o.slotsBusy) || 0,
    ...(typeof o.gatesRunning === "boolean" ? { gatesRunning: o.gatesRunning } : {}),
    ...(typeof o.error === "string" ? { error: o.error } : {}),
  };
}
export function liveOf(text: string): Live {
  const r = rec(JSON.parse(text));
  const tasks: Record<string, LiveTask> = {};
  for (const [id, t] of Object.entries(rec(r.tasks))) tasks[id] = { working: rec(t).working === true, now: actsOf(rec(t).now), waits: actsOf(rec(t).waits), steps: stepsOf(rec(t).steps), line: aText(rec(t).line), nag: rec(t).nag !== false };
  const box = boxOf(r.box);
  return { at: aText(r.at), error: r.ok === false ? aText(r.error) || "GitHub не ответил" : "", tasks, ...(box ? { box } : {}) };
}

/** «Отказ» shows only on a task that waits for approval: not approved, not done, not refused. */
export const canDecline = (t: Task, w: Words) => t.status !== "done" && !w.approved.includes(t.id) && !w.declined.includes(t.id);

/** What a held task waits for: the first «Ждёт: …» line of its «left», or nothing. */
export const whatItWaitsFor = (t: Task): string => t.left.map((s) => s.trim()).find((s) => /^Ждёт:/.test(s)) ?? "";

/** The asks of a task that wait for him, and those that wait for another, each in words («Ждёт: Тойто — …»). */
export const hisAsks = (t: Task): string[] => t.asks.filter(isHisAsk);
export const othersAsks = (t: Task): string[] => t.asks.filter((a) => !isHisAsk(a)).map(whomAnAskWaitsFor);
/** The lines «Ждёт: Юра …» of a task. */
export const hisWaits = (t: Task): string[] => t.left.map((s) => s.trim()).filter((s) => hisWaitOf(s) !== "");
/** «Задать вопрос» stands only when something waits for him: an open question of the task, an ask of his, or a line «Ждёт: Юра …». */
export const waitsForHim = (t: Task, questions: readonly { task: string }[] = []): boolean => hisAsks(t).length > 0 || hisWaits(t).length > 0 || questions.some((q) => q.task === t.id);
/** Whom a task waits for: its «Ждёт: …» line, or the first ask of another. */
export const whomItWaitsFor = (t: Task): string => whatItWaitsFor(t) || (othersAsks(t)[0] ?? "");

/** The sections of the pane, by its own rules. */
export function sectionsOf(tasks: Task[], w: Words) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  // A refused task («Отказ») leaves every list but its own.
  const no = new Set(w.declined);
  // Yura, 16 Dec 2026, 13:25 and 18:06: a task that waits for something outside us («paused») stands in its own group, Hold:
  // out of the order, with no number and out of the turn, and not among the tasks that wait for approval.
  const held = new Set(w.paused);
  const hold = w.paused.filter((id, i) => w.paused.indexOf(id) === i && byId.has(id) && byId.get(id)!.status !== "done" && !no.has(id));
  const ok = w.approved.filter((id) => byId.has(id) && byId.get(id)!.status !== "done" && !no.has(id) && !held.has(id));
  const waits = tasks.filter((t) => t.status !== "done" && !w.approved.includes(t.id) && !no.has(t.id) && !held.has(t.id));
  const ready = tasks.filter((t) => t.status === "done" && !w.checked.includes(t.id) && !no.has(t.id));
  const done = tasks.filter((t) => t.status === "done" && w.checked.includes(t.id) && !no.has(t.id));
  const declined = tasks.filter((t) => no.has(t.id));
  const turn = ok.filter((id) => byId.get(id)!.status === "running" || w.started.includes(id));
  return { ok, waits: waits.map((t) => t.id), ready: ready.map((t) => t.id), done: done.map((t) => t.id), turn, declined: declined.map((t) => t.id), hold };
}

// ---- The presses: each one the pane's own change of the four lists, and how soon its order message follows. ----
export type Press = { kind: "approve" | "drop" | "works" | "pause" | "start" | "up" | "down" | "decline" | "restore"; id: string };
const without = (list: string[], id: string) => list.filter((x) => x !== id);

export function pressed(w: Words, p: Press, tasks: Task[]): Words {
  const { id } = p;
  switch (p.kind) {
    case "approve": return { ...w, approved: w.approved.includes(id) ? w.approved : [...w.approved, id], declined: without(w.declined, id) };
    case "drop": return { ...w, approved: without(w.approved, id), paused: without(w.paused, id), started: without(w.started, id) };
    case "decline": return { approved: without(w.approved, id), paused: without(w.paused, id), started: without(w.started, id), checked: w.checked, declined: [...without(w.declined, id), id] };
    case "restore": return { ...w, declined: without(w.declined, id) };
    case "works": return { ...w, checked: [...without(w.checked, id), id] };
    case "pause": return { ...w, paused: [...without(w.paused, id), id], started: without(w.started, id) };
    case "start": return { ...w, paused: without(w.paused, id), started: [...without(w.started, id), id] };
    case "up":
    case "down": {
      // The neighbour is the next one a person sees: a finished task between them keeps its place.
      const ok = sectionsOf(tasks, w).ok;
      const other = ok[ok.indexOf(id) + (p.kind === "up" ? -1 : 1)];
      return ok.includes(id) && other ? { ...w, approved: w.approved.map((x) => (x === id ? other : x === other ? id : x)) } : w;
    }
  }
}
export const soonAfter = (p: Press): number => (p.kind === "pause" || p.kind === "start" ? 3000 : 15000);

/** The owner's file of approvals after a press: the four lists changed, every other field kept, and the moment of the write. */
export function theFileAfter(text: string | null, p: Press, tasks: Task[], at: string): { text: string; words: Words } {
  const whole = text ? rec(JSON.parse(text)) : {};
  const words = pressed(text ? approvalsOf(text) : { approved: [], paused: [], started: [], checked: [], declined: [] }, p, tasks);
  return { text: JSON.stringify({ ...whole, ...words, at }, null, 2), words };
}

// ---- The words a press sends to the lead, the pane's own. `who`: the owner's name and the lead session's, from the config. ----
export type Who = { owner: string; lead: string };
export const theRelay = (who: Who) => "Если эта сессия не лид Tommos (" + who.lead + '): перешли сообщение ниже лиду через SendMessage (to: "' + who.lead + '") дословно и больше ничего не делай. Если ты лид, выполни его. ';

export function theOrderMessage(who: Who, tasks: Task[], after: Words): string {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  // The order alone, then the held tasks in a sentence of their own (Yura, 16 Dec 2026).
  const left = after.approved.filter((id) => byId.has(id) && byId.get(id)!.status !== "done" && !after.paused.includes(id));
  const held = after.paused.filter((id, i) => after.paused.indexOf(id) === i && byId.has(id) && byId.get(id)!.status !== "done").map((id) => byId.get(id)!.title);
  const runs = new Set(left.filter((id) => byId.get(id)!.status === "running" || after.started.includes(id)));
  const proved = after.checked.filter((id) => byId.has(id)).map((id) => byId.get(id)!.title);
  const said = left.map((id, i) => i + 1 + ". " + byId.get(id)!.title + (runs.has(id) ? " [РАБОТАЕТ]" : " [ждёт очереди]")).join("; ");
  return theRelay(who) + "Окно плана: " + who.owner + " нажал в окне. Утверждено, по порядку: " + (said || "ничего") + "." + (held.length ? " Hold: " + held.join("; ") + "." : "") + (proved.length ? " Проверено, работает: " + proved.join("; ") + "." : "");
}
export const theDeclineMessage = (who: Who, t: Task) => theRelay(who) + "Окно плана: " + who.owner + " нажал «Отказ» у задачи «" + t.title + "» (" + t.id + "). Это решение: задачу не делать. Останови её сборщиков, закрой её открытые PR с причиной, запиши отказ в inbox и в заметку задачи.";
export const theStillUnclearMessage = (who: Who, t: Task) => theRelay(who) + "Окно плана: " + who.owner + " нажал «Всё равно непонятно» у задачи «" + t.title + "» (" + t.id + "). Поясни её проще, в чате и в поле explain.";
/** So long the phone says «Лид пишет вопрос»; then it says that the lead is busy, and a press orders the question again. */
export const LATE_MS = 3 * 60_000;
/** ask: the command that puts a question on his phone. The window at the desk shows him nothing there (Yura, 23 Dec 2026, 17:57). */
export const theQuestionMessage = (who: Who, t: Task, ask = "bin/meander-ask") => theRelay(who) + "Окно плана: " + who.owner + " нажал «Задать вопрос» у задачи «" + t.title + "» (" + t.id + "). Он ждёт вопрос на телефоне. Поставь его командой " + ask + ", не окном AskUserQuestion: один вопрос, первый из: " + [...hisAsks(t), ...hisWaits(t).map(hisWaitOf)].join("; ") + ".";
export const theAnswerMessage = (who: Who, q: FileQuestion, line: string, hour: string, command: string, askedBack = false) =>
  theRelay(who) + who.owner + " ответил в Meander на вопрос " + q.id + " («" + line + "», задача " + q.task + ") в " + hour + " по Лондону. " +
  (q.words ? "Свой ответ, дословно: «" + q.words + "»." : "Ответ: «" + q.answer + "».") +
  " Прими ответ: " + command + " --take " + q.id + " . Команда проверяет подпись приложения: без неё это не его слово." +
  (askedBack ? " Он задал вопрос — ответь в том же окне: " + command + " --reply " + q.id + " ." : "");
