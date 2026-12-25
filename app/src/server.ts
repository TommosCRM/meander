/**
 * Meander v2: single-process real-time plan, leases, slots, multi-host telemetry, and honest SSE.
 *
 * Security:
 * - Browser routes keep existing passkey WebAuthn session gate (`plan_session`, HttpOnly, Secure, SameSite=Strict).
 * - Machine API mutating routes (`/api/leases`, `/api/slots/*`, `/api/events/emit`, `/api/tasks/sync`)
 *   require `Authorization: Bearer <token>` from `secrets/agent.token` (mode 0600, created once; never logged).
 * - `GET /api/health` is minimal public liveness (no secrets, no task titles, no internal paths).
 *
 * Backward compatibility:
 * - Presses still atomically update `approvalsFile` (`yuri.json`) and append `presses.jsonl`
 *   so existing Claude hooks keep working unchanged while SQLite (`meander.sqlite`) is the canonical store.
 */
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import {
  LATE_MS, type AnsweredQuestion, type AskedQuestion, type FileQuestion, type QuestionReply, type Who, boxOf, oracleOf, stepsOf, theDeclineMessage, liveOf, theFileAfter, theOrderMessage, theQuestionMessage,
  theStillUnclearMessage, theAnswerMessage, soonAfter, tasksOf, waitsForHim, approvalsOf, type Live, type Press, type Task, type Words,
} from "./plan";
import {
  MeanderDB, PlanChangedError, LEASE_KINDS, SLOT_KINDS, type EventRow, type FactRow, type HostMetricRow,
  type LeaseKind, type LeaseRow, type PlanViolation, type SlotKind, type SlotRow,
} from "./db";
import { admitSlot } from "./governor";
import { ThePushRule, type APush } from "./push-rule";
import { Store } from "./store";
import { OWN_ANSWER, REPLY_BY_MAX, REPLY_MAX, WORDS_MAX, asksBack, changeQuestions, isAQuestion, isHis, londonHour, readQuestions, repliesOf, signed, theLineOf, whyNotReply } from "../../daemon/questions.mjs";
import { SHIP_NOW_CHANGED_MSG, SHIP_NOW_FILE, buildShipNowPayload, changeShipNow, isShipNowEntry, readShipNow, shipNowChallenge, shipNowWordsHash } from "../../daemon/ship-now.mjs";
import {
  GATES_REPO, buildWaitingSnapshot, fetchGatesPrsWithGh, gatesPrViewOf, parseApproverLogins,
  type GatesPrRaw, type GatesPrView,
} from "./gates-prs";

export type ShipNowPayload = {
  v: 1;
  action: "ship_now" | "ship_now_key_proof";
  repo: string;
  pr: number;
  sha: string;
  words: string;
  issued_at: number;
  expires_at: number;
};

export type ShipNowProof = {
  v: 1;
  payload: ShipNowPayload;
  assertion: {
    id: string;
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
  };
};

export type ShipNowEntry = {
  id: string;
  at: string;
  repo: string;
  pr: number;
  sha: string;
  title: string;
  reason: string;
  kind: "ship_now" | "key_proof";
  state: "open" | "signed" | "cancelled" | "withdrawn";
  proof: ShipNowProof | null;
  signedAt: string | null;
};

export type ShipNowView = Pick<ShipNowEntry, "id" | "at" | "repo" | "pr" | "sha" | "title" | "reason" | "kind">;

export type Config = {
  planDir: string;
  approvalsFile: string;
  who: Who;
  stateDir: string;
  /** Where `meander.sqlite` lives (defaults to `${stateDir}/meander.sqlite`; tests pass `:memory:`). */
  dbPath?: string;
  rpID: string;
  origin: string;
  pages: { dir: string; publicFiles: Set<string> };
  now?: () => number;
  send?: ((p: APush) => Promise<void>) | null;
  vapidPublic?: string;
  /** The project of this plan, `owner/name` (the config's `repo`): each signed answer names it. */
  repo?: string;
  /** The store of the owner's own words (`<day>.jsonl`): each signed answer leaves one line there. No path, no line. */
  wordsDir?: string;
  /** Optional override for tests. */
  agentToken?: string;
  /** GitHub repo to poll for PRs missing owner approval (default `TommosCRM/gates`). */
  gatesRepo?: string;
  /** GitHub login(s) whose `APPROVED` review clears a `gates` PR (or `MEANDER_APPROVER_LOGIN`). */
  gatesApproverLogin?: string;
  /** Optional injectable PR fetcher for tests (defaults to `gh pr list`). */
  fetchGatesPrs?: () => Promise<GatesPrRaw[]>;
};

export type ViewV2 = {
  version: "2.0.0";
  tasks: Task[];
  words: Words;
  live: Live;
  error: string;
  conflicts: string[];
  hosts: HostMetricRow[];
  leases: LeaseRow[];
  slots: SlotRow[];
  events: EventRow[];
  facts: FactRow[];
  /** The lead's questions with no answer, the oldest first, each with its task's title. */
  questions: AskedQuestion[];
  /** His last answers (24 hours, five at most), the newest first. */
  answered: AnsweredQuestion[];
  questionsError: string;
  /** The tasks where he pressed «Задать вопрос» and no question came yet: the moment of the press, by the task's id. */
  awaited: Record<string, string>;
  /** Open hardware-Passkey «Выпустить сейчас» / key-proof requests waiting on the phone. */
  shipNow: ShipNowView[];
  shipNowError: string;
  /** Open non-draft PRs in `TommosCRM/gates` missing owner's `APPROVED` review. */
  gatesPrs: GatesPrView[];
  gatesPrsError: string;
};

const ANSWERED_MS = 24 * 3600_000;
/** An answer no lead has taken is said again after this time: the pane drops a line written while no session listened. */
export const SAY_AGAIN_MS = 10 * 60_000;
const MEANDER_ASK = join(import.meta.dir, "../../bin/meander-ask");
const KEEP_HIS_ANSWER = join(import.meta.dir, "../../daemon/keep-his-answer.py");

const COOKIE = "plan_session";
const CHALLENGE = "plan_challenge";
const SHIP_NOW_CHALLENGE = "plan_ship_now_challenge";
const PRESSES = ["approve", "drop", "works", "pause", "start", "up", "down", "decline", "restore"] as const;

export function cookieOf(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=") || null;
  }
  return null;
}

const aCookie = (name: string, value: string, maxAge: number) => `${name}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
const json = (v: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(v), { ...init, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...(init.headers ?? {}) } });

function loadOrCreateAgentToken(stateDir: string): string {
  const file = join(stateDir, "agent.token");
  if (existsSync(file)) {
    const t = readFileSync(file, "utf8").trim();
    if (t.length >= 24) return t;
  }
  const tok = randomBytes(32).toString("base64url");
  writeFileSync(file, tok + "\n", { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  return tok;
}

/** The key pair that signs his answers: the private half stays in secrets/, bin/meander-ask checks with the public one. */
function loadOrCreateAnswerKey(stateDir: string) {
  const file = join(stateDir, "answers.key");
  if (!existsSync(file)) writeFileSync(file, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const own = createPrivateKey(readFileSync(file, "utf8"));
  const pub = createPublicKey(own);
  writeFileSync(join(stateDir, "answers.pub"), pub.export({ type: "spki", format: "pem" }), { mode: 0o600 });
  return { own, pub };
}

function bearerMatches(req: Request, expected: string): boolean {
  const h = req.headers.get("authorization") ?? "";
  if (!h.startsWith("Bearer ")) return false;
  const given = h.slice(7).trim();
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

export function theApp(cfg: Config) {
  const now = cfg.now ?? Date.now;
  const store = new Store(cfg.stateDir);
  const db = new MeanderDB(cfg.dbPath ?? join(cfg.stateDir, "meander.sqlite"));
  const agentToken = cfg.agentToken ?? loadOrCreateAgentToken(cfg.stateDir);

  const answerKey = loadOrCreateAnswerKey(cfg.stateDir);

  const TASKS = join(cfg.planDir, "tasks.json");
  const QUESTIONS = join(cfg.planDir, "questions.json");
  const SHIP_NOW = join(cfg.planDir, SHIP_NOW_FILE);
  const APPROVALS = join(cfg.planDir, cfg.approvalsFile);
  const CORES = join(cfg.planDir, "cores.json");
  const ORACLE = join(cfg.planDir, "oracle.json");
  const PRESSES_FILE = join(cfg.planDir, "presses.jsonl");

  const view: ViewV2 = {
    version: "2.0.0",
    tasks: [],
    words: { approved: [], paused: [], started: [], checked: [], declined: [] },
    live: { at: "", error: "", tasks: {} },
    error: "",
    conflicts: [],
    hosts: [],
    leases: [],
    slots: [],
    events: [],
    facts: [],
    questions: [],
    answered: [],
    questionsError: "",
    awaited: JSON.parse(db.getMeta("awaited") ?? "{}"),
    shipNow: [],
    shipNowError: "",
    gatesPrs: db.listOpenGatesPrs().map(gatesPrViewOf),
    gatesPrsError: "",
  };

  const phones = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const eventClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const rule = new ThePushRule();
  const challenges = new Map<string, { challenge: string; until: number; join?: string }>();
  const shipNowChallenges = new Map<string, { id: string; payload: ShipNowPayload; challenge: string; until: number }>();
  let seen = "";
  let pending: ReturnType<typeof setTimeout> | null = null;
  let lastPlanViolations: PlanViolation[] = [];
  let titles = new Map<string, string>();
  let taskCreatedAt = new Map<string, string>();
  const saidAt = new Map<string, number>();

  const refreshDynamicView = () => {
    const t = now();
    view.hosts = db.listHostMetrics();
    view.leases = db.listActiveLeases(t);
    view.slots = db.listActiveSlots(undefined, t);
    view.events = db.listEvents(120);
    view.facts = db.listFacts(t);
    // Keep live.oracle synced with native SQLite Oracle host metric
    const o = view.hosts.find((h) => h.host === "oracle");
    if (o) {
      view.live = {
        ...view.live,
        oracle: {
          at: new Date(o.ts).toISOString(),
          ok: o.ok,
          load: o.ok ? o.load1 : null,
          cores: o.cores,
          slots: o.slots_total,
          slotsBusy: o.slots_busy,
          gatesRunning: o.gates_running,
          error: o.error,
        },
      };
    }
  };

  const tell = () => {
    refreshDynamicView();
    const enc = new TextEncoder();
    const line = enc.encode("data: " + JSON.stringify(view) + "\n\n");
    for (const c of phones) { try { c.enqueue(line); } catch { phones.delete(c); } }
  };

  const emitEvent = (e: { kind: string; task_id?: string | null; host?: string | null; actor?: string | null; summary: string; data?: Record<string, unknown> | null }): EventRow => {
    const row = db.appendEvent({ ...e, ts: now() });
    const enc = new TextEncoder();
    const frame = enc.encode(`id: ${row.id}\nevent: ${row.kind}\ndata: ${JSON.stringify(row)}\n\n`);
    for (const c of eventClients) { try { c.enqueue(frame); } catch { eventClients.delete(c); } }
    return row;
  };

  const aLook = async () => {
    const push = rule.observe({ tasks: view.tasks, words: view.words, live: view.live, conflicts: new Set(view.conflicts) }, now());
    if (push && cfg.send) await cfg.send(push).catch((e) => console.error("[push] not sent:", String(e).slice(0, 160)));
  };

  function readThePlan(): boolean {
    try {
      const t = readFileSync(TASKS, "utf8");
      const y = existsSync(APPROVALS) ? readFileSync(APPROVALS, "utf8") : '{"approved":[]}';
      if (t + y === seen) return false;
      const rawTasks = JSON.parse(t) as unknown;
      const parsedTasks = tasksOf(t);
      const words = approvalsOf(y);
      const ts = now();
      let rejected: PlanViolation[] = [];
      if (Array.isArray(rawTasks)) {
        const rawList = rawTasks as Array<{ id?: string; title?: string; createdAt?: string; textAt?: string }>;
        titles = new Map(rawList.map((x) => [String(x?.id), String(x?.title ?? "")]));
        taskCreatedAt = new Map(
          rawList.flatMap((x) => {
            const id = typeof x?.id === "string" ? x.id : "";
            const ts = typeof x?.createdAt === "string" && x.createdAt ? x.createdAt : typeof x?.textAt === "string" ? x.textAt : "";
            return id && ts ? [[id, ts] as const] : [];
          }),
        );
        const res = db.replaceTasksFromJson(rawTasks, parsedTasks, ts);
        rejected = res.rejected;
      }
      lastPlanViolations = rejected;
      db.setWords(words, ts);
      const effectiveTasks = rejected.length ? db.listTasks() : parsedTasks;
      view.tasks = effectiveTasks;
      view.words = words;
      if (rejected.length) {
        const msg = "PLAN CHANGED: " + rejected.map((v) => v.error).join("; ");
        view.error = msg.slice(0, 300);
        db.setFact({ key: "plan.tasks_json", value: { count: effectiveTasks.length, rejected: rejected.length }, source: "tasks.json", observed_at: ts, ttl_ms: 120_000, status: "stale", error: view.error });
        emitEvent({ kind: "plan_changed", actor: "sync", summary: view.error, data: { violations: rejected } });
      } else {
        db.setFact({ key: "plan.tasks_json", value: { count: effectiveTasks.length }, source: "tasks.json", observed_at: ts, ttl_ms: 120_000, status: "fresh" });
        view.error = "";
      }
      seen = t + y;
      return true;
    } catch (e) {
      seen = "";
      const err = "План не прочитан: " + String(e).slice(0, 140);
      view.error = err;
      db.setFact({ key: "plan.tasks_json", value: null, source: "tasks.json", observed_at: null, ttl_ms: 120_000, status: "unread", error: err });
      return true;
    }
  }

  function readTheCores(): boolean {
    let changed = false;
    try {
      const box = boxOf(JSON.parse(readFileSync(CORES, "utf8")));
      if (box && JSON.stringify(box) !== JSON.stringify(view.live.box)) {
        view.live = { ...view.live, box };
        changed = true;
      }
    } catch {}
    try {
      const o = oracleOf(JSON.parse(readFileSync(ORACLE, "utf8")));
      if (o && JSON.stringify(o) !== JSON.stringify(view.live.oracle)) {
        view.live = { ...view.live, oracle: o };
        changed = true;
      }
    } catch {}
    return changed;
  }

  function takeTheLive(stdout: string) {
    const l = liveOf(stdout);
    const ts = now();
    view.live = { ...l, box: view.live.box ?? l.box, ...(view.live.oracle ? { oracle: view.live.oracle } : {}) };
    db.setFact({
      key: "github.plan_live",
      value: { tasks: Object.keys(l.tasks).length },
      source: "plan-live.mjs",
      observed_at: l.error ? null : ts,
      ttl_ms: 60_000,
      status: l.error ? "unread" : "fresh",
      error: l.error || null,
    });
  }

  function append(text: string) {
    appendFileSync(PRESSES_FILE, JSON.stringify({ at: new Date(now()).toISOString(), text }) + "\n");
  }

  async function press(p: Press): Promise<Response> {
    const before = existsSync(APPROVALS) ? readFileSync(APPROVALS, "utf8") : null;
    const ts = now();
    const { text, words } = theFileAfter(before, p, view.tasks, new Date(ts).toISOString());
    const tmp = APPROVALS + ".phone.tmp";
    writeFileSync(tmp, text);
    renameSync(tmp, APPROVALS);
    db.setWords(words, ts);
    view.words = words;
    seen = "";
    const title = view.tasks.find((t) => t.id === p.id)?.title ?? p.id;
    emitEvent({ kind: "press", task_id: p.id, actor: cfg.who.owner, summary: `${cfg.who.owner}: ${p.kind} «${title}»`, data: { kind: p.kind } });
    if (p.kind === "decline") append(theDeclineMessage(cfg.who, view.tasks.find((t) => t.id === p.id)!));
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => { pending = null; append(theOrderMessage(cfg.who, view.tasks, view.words)); }, soonAfter(p));
    tell();
    return json({ ok: true, words });
  }

  function keepAwaited(awaited: Record<string, string>) {
    view.awaited = awaited;
    db.setMeta("awaited", JSON.stringify(awaited));
  }

  /** «Задать вопрос»: a question that stands needs no order, and one order is enough while the lead writes. */
  function askTheLead(t: Task) {
    readTheQuestions();
    const at = now(), before = view.awaited[t.id];
    if (view.questions.some((q) => q.task === t.id) || (before && at - Date.parse(before) < LATE_MS)) return;
    append(theQuestionMessage(cfg.who, t, MEANDER_ASK));
    keepAwaited({ ...view.awaited, [t.id]: new Date(at).toISOString() });
    emitEvent({ kind: "say", task_id: t.id, actor: cfg.who.owner, summary: `${cfg.who.owner}: ask «${t.title}»` });
  }

  /** Each look of questions.json: what stands on the phone, one push for a new question, and an answer no lead took is said again. */
  function readTheQuestions(): boolean {
    const theView = () => JSON.stringify([view.questions, view.answered, view.questionsError, view.awaited]);
    const was = theView();
    const t = now();
    try {
      const all = readQuestions(QUESTIONS) as FileQuestion[];
      const good = all.filter(isAQuestion);
      const his = good.filter((q) => isHis(q, answerKey.pub));
      // An answer the app did not sign is no answer: the question still waits for him.
      const open = good.filter((q) => q.state === "open" || (q.state === "answered" && !his.includes(q))).sort((a, b) => a.at.localeCompare(b.at));
      const odd = all.length - good.length, forged = open.filter((q) => q.state === "answered").length;
      view.questionsError = [odd ? `Вопросы: ${odd} не по формату, не показано` : "", forged ? `Вопросы: ${forged} с ответом без верной подписи, ответ не принят` : ""].filter(Boolean).join(". ");
      view.questions = open.map(({ id, at, task, header, question, situation, before, was, now, options, desk }) => ({ id, at, task, title: titles.get(task) || task, header, question, situation, before, was, now, options, desk }));
      const lastAt = (q: FileQuestion) => Math.max(Date.parse(q.answeredAt!), ...repliesOf(q).map((r: QuestionReply) => Date.parse(r.at)));
      view.answered = his.filter((q) => t - lastAt(q) < ANSWERED_MS).sort((a, b) => lastAt(b) - lastAt(a)).slice(0, 5)
        .map((q) => {
          const replies = repliesOf(q) as QuestionReply[];
          const waitingForReply = asksBack(q) && replies.length === 0;
          return {
            id: q.id,
            question: theLineOf(q),
            answer: q.answer!,
            ...(q.words !== undefined ? { words: q.words } : {}),
            answeredAt: q.answeredAt!,
            ...(replies.length ? { replies } : {}),
            ...(waitingForReply ? { waitingForReply: true } : {}),
          };
        });

      // His wait ends with a question of the task, when the task asks him nothing more, and after a day.
      const waits = Object.entries(view.awaited).filter(([id, at]) => {
        const task = view.tasks.find((x) => x.id === id);
        return (!view.tasks.length || (task && waitsForHim(task))) && t - Date.parse(at) < ANSWERED_MS && !view.questions.some((q) => q.task === id) && !good.some((q) => q.task === id && q.at > at);
      });
      if (waits.length < Object.keys(view.awaited).length) keepAwaited(Object.fromEntries(waits));

      // One push for one question, at once and never again, also after a restart: not under the ten-minute bound of push-rule.ts.
      const pushed = new Set<string>(JSON.parse(db.getMeta("questions_pushed") ?? "[]"));
      const fresh = view.questions.filter((q) => !pushed.has(q.id));
      if (fresh.length) {
        db.setMeta("questions_pushed", JSON.stringify([...all.map((q) => q.id).filter((id) => pushed.has(id)), ...fresh.map((q) => q.id)]));
        for (const q of fresh) void cfg.send?.({ title: "Вопрос: " + q.title, body: theLineOf(q), lines: [theLineOf(q)], url: "/?q=" + q.id, tag: q.id }).catch((e) => console.error("[push] not sent:", String(e).slice(0, 160)));
      }
      for (const q of his) {
        if (q.takenAt || t - (saidAt.get(q.id) ?? Date.parse(q.answeredAt!)) < SAY_AGAIN_MS) continue;
        saidAt.set(q.id, t);
        append(theAnswerMessage(cfg.who, q, theLineOf(q), londonHour(q.answeredAt!), MEANDER_ASK, asksBack(q) && !repliesOf(q).length));
      }
      // One push per reply posted back into an answered question thread (both CLI and HTTP API paths).
      const liveReplies: Array<{ q: FileQuestion; key: string; reply: QuestionReply }> = [];
      for (const q of his) {
        const rs = repliesOf(q) as QuestionReply[];
        rs.forEach((reply, idx) => liveReplies.push({ q, key: `${q.id}:${idx}:${reply.at}`, reply }));
      }
      const pushedReplies = new Set<string>(JSON.parse(db.getMeta("replies_pushed") ?? "[]"));
      const freshReplies = liveReplies.filter((x) => !pushedReplies.has(x.key));
      if (freshReplies.length) {
        const liveKeys = new Set(liveReplies.map((x) => x.key));
        db.setMeta("replies_pushed", JSON.stringify([...[...pushedReplies].filter((k) => liveKeys.has(k)), ...freshReplies.map((x) => x.key)]));
        for (const { q, key, reply } of freshReplies) {
          if (t - Date.parse(reply.at) >= ANSWERED_MS) continue;
          const preview = reply.text.slice(0, 200);
          void cfg.send?.({ title: "Ответ: " + (titles.get(q.task) || q.task), body: preview, lines: [preview], url: "/?q=" + q.id, tag: key }).catch((e) => console.error("[push] not sent:", String(e).slice(0, 160)));
        }
      }
    } catch (e) {
      view.questionsError = "Вопросы не прочитаны: " + String(e).slice(0, 140);
    }
    return theView() !== was;
  }

  /** Reads ship-now.json, updates open Passkey requests on the phone, and sends one push per new open request. */
  function readTheShipNow(): boolean {
    const theView = () => JSON.stringify([view.shipNow, view.shipNowError]);
    const was = theView();
    try {
      const all = readShipNow(SHIP_NOW) as ShipNowEntry[];
      const good = all.filter(isShipNowEntry);
      const open = good.filter((e) => e.state === "open").sort((a, b) => a.at.localeCompare(b.at));
      const odd = all.length - good.length;
      view.shipNowError = odd ? `Выпустить сейчас: ${odd} записей не по формату, не показано` : "";
      view.shipNow = open.map(({ id, at, repo, pr, sha, title, reason, kind }) => ({ id, at, repo, pr, sha, title, reason, kind }));

      const pushed = new Set<string>(JSON.parse(db.getMeta("ship_now_pushed") ?? "[]"));
      const fresh = view.shipNow.filter((e) => !pushed.has(e.id));
      if (fresh.length) {
        db.setMeta("ship_now_pushed", JSON.stringify([...all.map((e) => e.id).filter((id) => pushed.has(id)), ...fresh.map((e) => e.id)]));
        for (const e of fresh) {
          const title = e.kind === "key_proof" ? "Проверка ключа телефона" : `Выпустить сейчас: PR #${e.pr}`;
          void cfg.send?.({ title, body: e.title, lines: [e.reason.slice(0, 200)], url: "/", tag: e.id }).catch((err) => console.error("[push] not sent:", String(err).slice(0, 160)));
        }
      }
    } catch (e) {
      view.shipNowError = "Выпустить сейчас не прочитано: " + String(e).slice(0, 140);
    }
    return theView() !== was;
  }

  /** Polls open PRs in `TommosCRM/gates`, updates SQLite + view, dedupes Web Push, and records facts honestly. */
  async function syncGatesPrs(): Promise<boolean> {
    const gatesRepo = (cfg.gatesRepo ?? GATES_REPO).trim() || GATES_REPO;
    const approverLogins = parseApproverLogins(cfg.gatesApproverLogin ?? process.env.MEANDER_APPROVER_LOGIN);
    const was = JSON.stringify([view.gatesPrs, view.gatesPrsError]);
    const t = now();
    try {
      const openPrs = await (cfg.fetchGatesPrs ?? (() => fetchGatesPrsWithGh(gatesRepo)))();
      const res = db.syncGatesPrs({ repo: gatesRepo, openPrs, approverLogins, now: t });
      view.gatesPrs = res.waiting.map(gatesPrViewOf);
      view.gatesPrsError = "";
      db.setFact({
        key: "github.gates_prs",
        value: { waiting: res.waiting.length, totalOpen: openPrs.length, repo: gatesRepo },
        source: "gh pr list",
        observed_at: t,
        ttl_ms: 300_000,
        status: "fresh",
      });
      for (const n of res.enteredNumbers) {
        const pr = res.waiting.find((r) => r.pr_number === n);
        if (pr) emitEvent({ kind: "gates_pr_waiting", actor: "gates-poller", summary: `gates PR #${n} ждёт Approve: ${pr.title}`, data: { pr: n, url: pr.url } });
      }
      for (const n of res.resolvedNumbers) {
        emitEvent({ kind: "gates_pr_resolved", actor: "gates-poller", summary: `gates PR #${n} снят с ожидания (approved/merged/closed)`, data: { pr: n } });
      }
      for (const { row, cycleKey } of res.toPush) {
        db.markGatesPrPushed(row.pr_number, cycleKey);
        void cfg.send?.({
          title: `Gates PR #${row.pr_number} ждёт Approve`,
          body: row.title,
          lines: [`${row.author || "bot"} · ${row.url}`],
          url: row.url,
          tag: `gates-pr-${row.pr_number}`,
        }).catch((err) => console.error("[push] not sent:", String(err).slice(0, 160)));
      }
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e).slice(0, 140);
      view.gatesPrsError = "Gates PR не прочитаны: " + msg;
      const prevFact = db.listFacts(t).find((f) => f.key === "github.gates_prs");
      const prevObservedAt = prevFact?.observed_at ?? null;
      db.setFact({
        key: "github.gates_prs",
        value: { waiting: view.gatesPrs.length, repo: gatesRepo },
        source: "gh pr list",
        observed_at: prevObservedAt,
        ttl_ms: 300_000,
        status: prevObservedAt != null ? "stale" : "unread",
        error: msg,
      });
    }
    const changed = JSON.stringify([view.gatesPrs, view.gatesPrsError]) !== was;
    if (changed) tell();
    return changed;
  }

  /** Strict phone-session check for hardware-Passkey routes: Agent Bearer token ALWAYS gets 403. */
  function requirePhoneSession(req: Request): Response | null {
    if (req.headers.has("authorization")) return json({ error: "Только телефон владельца." }, { status: 403 });
    if (!store.aSessionHolds(cookieOf(req, COOKIE), now())) return json({ error: "Нужен вход." }, { status: 401 });
    if (!sameOrigin(req)) return json({ error: "Не тот запрос." }, { status: 403 });
    return null;
  }

  async function shipNowRoute(req: Request, path: string): Promise<Response> {
    const deny = requirePhoneSession(req);
    if (deny) return deny;
    const t = now();
    for (const [k, c] of shipNowChallenges) if (c.until < t) shipNowChallenges.delete(k);

    if (path === "/api/ship-now/options") {
      const b = await body<{ id?: unknown }>(req);
      if (typeof b?.id !== "string" || !/^sn-[0-9a-f]{8}$/.test(b.id)) return json({ error: "Неверный запрос." }, { status: 400 });
      let all: ShipNowEntry[];
      try { all = readShipNow(SHIP_NOW) as ShipNowEntry[]; } catch (e) { return json({ error: String(e).slice(0, 160) }, { status: 503 }); }
      const entry = all.find((x) => x?.id === b.id);
      if (!entry || !isShipNowEntry(entry)) return json({ error: "Запрос не найден." }, { status: 404 });
      if (entry.state !== "open") return json({ error: `Запрос уже закрыт (${entry.state}).` }, { status: 409 });
      const s = store.read();
      if (!s.passkeys.length) return json({ error: "На телефоне нет Passkey." }, { status: 400 });

      const payload = buildShipNowPayload(entry, t) as ShipNowPayload;
      const challenge = shipNowChallenge(payload);
      const key = crypto.randomUUID();
      shipNowChallenges.set(key, { id: entry.id, payload, challenge, until: t + 300_000 });
      return json(
        {
          payload,
          options: {
            challenge,
            rpId: cfg.rpID,
            timeout: 60_000,
            userVerification: "required",
            allowCredentials: s.passkeys.map((p) => ({ id: p.id, transports: p.transports })),
          },
        },
        { headers: { "set-cookie": aCookie(SHIP_NOW_CHALLENGE, key, 300) } },
      );
    }

    if (path === "/api/ship-now/verify") {
      const k = cookieOf(req, SHIP_NOW_CHALLENGE);
      const c = k ? shipNowChallenges.get(k) : undefined;
      if (k) shipNowChallenges.delete(k);
      const clearCookie = { "set-cookie": aCookie(SHIP_NOW_CHALLENGE, "", 0) };
      if (!c || c.until < t) return json({ error: "Запрос подписи истёк. Нажмите ещё раз." }, { status: 400, headers: clearCookie });

      const b = await body<{
        id?: unknown;
        response?: {
          id?: unknown;
          response?: { clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown };
        };
      }>(req);
      const resp = b?.response;
      if (
        typeof b?.id !== "string" ||
        b.id !== c.id ||
        !resp ||
        typeof resp.id !== "string" ||
        typeof resp.response?.clientDataJSON !== "string" ||
        typeof resp.response?.authenticatorData !== "string" ||
        typeof resp.response?.signature !== "string"
      ) {
        return json({ error: "Неверный ответ ключа." }, { status: 400, headers: clearCookie });
      }

      const s = store.read();
      const key = s.passkeys.find((p) => p.id === resp.id);
      if (!key) return json({ error: "Неизвестный ключ." }, { status: 400, headers: clearCookie });

      let verified;
      try {
        verified = await verifyAuthenticationResponse({
          response: resp as never,
          expectedChallenge: c.challenge,
          expectedOrigin: cfg.origin,
          expectedRPID: cfg.rpID,
          requireUserVerification: true,
          credential: {
            id: key.id,
            publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")),
            counter: key.counter,
            transports: key.transports as never,
          },
        });
      } catch (e) {
        return json({ error: "Подпись не принята: " + String(e).slice(0, 140) }, { status: 400, headers: clearCookie });
      }
      if (!verified.verified) return json({ error: "Подпись не прошла проверку." }, { status: 400, headers: clearCookie });

      const proof: ShipNowProof = {
        v: 1,
        payload: c.payload,
        assertion: {
          id: resp.id,
          clientDataJSON: resp.response.clientDataJSON,
          authenticatorData: resp.response.authenticatorData,
          signature: resp.response.signature,
        },
      };

      let done: { entry?: ShipNowEntry; error?: string; status?: number };
      try {
        done = changeShipNow(SHIP_NOW, (all: ShipNowEntry[]) => {
          const entry = all.find((x) => x?.id === c.id);
          if (!entry || !isShipNowEntry(entry)) return { error: "Запрос не найден.", status: 404 };
          if (entry.state !== "open") return { error: `Запрос уже закрыт (${entry.state}).`, status: 409 };
          if (
            entry.repo !== c.payload.repo ||
            entry.pr !== c.payload.pr ||
            entry.sha !== c.payload.sha ||
            shipNowWordsHash(entry.title, entry.reason) !== c.payload.words
          ) {
            return { error: SHIP_NOW_CHANGED_MSG, status: 409 };
          }
          entry.state = "signed";
          entry.signedAt = new Date(t).toISOString();
          entry.proof = proof;
          return { entry };
        });
      } catch (e) {
        return json({ error: String(e instanceof Error ? e.message : e).slice(0, 160) }, { status: 503, headers: clearCookie });
      }
      if (!done.entry) {
        if (readTheShipNow()) tell();
        return json({ error: done.error }, { status: done.status, headers: clearCookie });
      }

      store.change((x) => {
        const p = x.passkeys.find((q) => q.id === key.id);
        if (p) p.counter = verified.authenticationInfo.newCounter;
      });
      const label = done.entry.kind === "key_proof" ? "Проверка ключа телефона" : `PR #${done.entry.pr} (${done.entry.sha.slice(0, 9)})`;
      emitEvent({
        kind: "ship_now_signed",
        actor: cfg.who.owner,
        summary: `${cfg.who.owner} подписал «Выпустить сейчас»: ${label}`,
        data: { id: done.entry.id, kind: done.entry.kind, pr: done.entry.pr, sha: done.entry.sha, expires_at: c.payload.expires_at },
      });
      readTheShipNow();
      tell();
      return json({ ok: true, proof }, { headers: clearCookie });
    }

    if (path === "/api/ship-now/cancel") {
      const b = await body<{ id?: unknown }>(req);
      if (typeof b?.id !== "string" || !/^sn-[0-9a-f]{8}$/.test(b.id)) return json({ error: "Неверный запрос." }, { status: 400 });
      let done: { entry?: ShipNowEntry; error?: string; status?: number };
      try {
        done = changeShipNow(SHIP_NOW, (all: ShipNowEntry[]) => {
          const entry = all.find((x) => x?.id === b.id);
          if (!entry || !isShipNowEntry(entry)) return { error: "Запрос не найден.", status: 404 };
          if (entry.state !== "open") return { error: `Запрос уже закрыт (${entry.state}).`, status: 409 };
          entry.state = "cancelled";
          return { entry };
        });
      } catch (e) {
        return json({ error: String(e instanceof Error ? e.message : e).slice(0, 160) }, { status: 503 });
      }
      if (!done.entry) {
        if (readTheShipNow()) tell();
        return json({ error: done.error }, { status: done.status });
      }
      emitEvent({
        kind: "ship_now_cancelled",
        actor: cfg.who.owner,
        summary: `${cfg.who.owner} отклонил «Выпустить сейчас»: ${done.entry.kind === "key_proof" ? "key_proof" : `PR #${done.entry.pr}`}`,
        data: { id: done.entry.id, pr: done.entry.pr },
      });
      readTheShipNow();
      tell();
      return json({ ok: true });
    }

    return json({ error: "Нет такого адреса." }, { status: 404 });
  }

  async function answer(req: Request): Promise<Response> {
    if (Number(req.headers.get("content-length") ?? 0) > 16_384) return json({ error: "Слишком длинно." }, { status: 413 });
    const b = await body<{ id?: unknown; label?: unknown; words?: unknown }>(req);
    const own = b?.label === undefined;
    if (typeof b?.id !== "string" || (own ? typeof b.words !== "string" || !b.words.trim() : typeof b.label !== "string" || b.words !== undefined)) return json({ error: "Нет ответа." }, { status: 400 });
    if (own && (b.words as string).length > WORDS_MAX) return json({ error: `Слишком длинно: не больше ${WORDS_MAX} знаков.` }, { status: 413 });
    let done: { q?: FileQuestion; error?: string; status?: number };
    try {
      done = changeQuestions(QUESTIONS, (all: FileQuestion[]) => {
        const q = all.find((x) => x.id === b.id);
        if (!q || !isAQuestion(q)) return { error: "Нет такого вопроса.", status: 404 };
        if (isHis(q, answerKey.pub)) return { error: `ответ уже дан в ${londonHour(q.answeredAt!)}: «${q.words ?? q.answer}».`, status: 409 };
        if (q.state === "withdrawn") return { error: "вопрос снят, ответ не нужен.", status: 409 };
        if (!own && !q.options.some((o) => o.label === b.label)) return { error: "Нет такого ответа.", status: 400 };
        delete q.takenAt;
        delete q.words;
        delete q.project;
        Object.assign(q, { state: "answered", answer: own ? OWN_ANSWER : b.label, ...(own ? { words: b.words } : {}), answeredAt: new Date(now()).toISOString(), ...(cfg.repo ? { project: cfg.repo } : {}) });
        q.sig = signed(q, answerKey.own);
        return { q };
      });
    } catch (e) {
      return json({ error: String(e instanceof Error ? e.message : e).slice(0, 160) }, { status: 503 });
    }
    if (!done.q) { if (readTheQuestions()) tell(); return json({ error: done.error }, { status: done.status }); }
    // The file holds the answer now; a line that cannot be written is said again by readTheQuestions.
    // An answer to the window's question goes back into the window's call (bin/meander-ask --desk); a line only when no one takes it.
    try { if (!done.q.desk) append(theAnswerMessage(cfg.who, done.q, theLineOf(done.q), londonHour(done.q.answeredAt!), MEANDER_ASK, asksBack(done.q))); } catch (e) { console.error("[answer] not said:", String(e).slice(0, 160)); }
    emitEvent({ kind: "answer", task_id: done.q.task, actor: cfg.who.owner, summary: `${cfg.who.owner} ответил: «${theLineOf(done.q)}»` });
    readTheQuestions();
    tell();
    await keepHisWords(done.q);
    return json({ ok: true });
  }

  async function replyToQuestion(req: Request, id: string): Promise<Response> {
    if (Number(req.headers.get("content-length") ?? 0) > 16_384) return json({ error: "Слишком длинно." }, { status: 413 });
    if (!/^q-[0-9a-f]{8}$/.test(id)) return json({ error: "Нет такого вопроса." }, { status: 400 });
    const b = await body<{ text?: unknown; by?: unknown }>(req);
    const why = whyNotReply(b?.text);
    if (why) return json({ error: why }, { status: typeof b?.text === "string" && b.text.length > REPLY_MAX ? 413 : 400 });
    let by = "";
    if (b?.by !== undefined) {
      if (typeof b.by !== "string") return json({ error: "Неверное поле by." }, { status: 400 });
      by = b.by.trim();
      if (by.length > REPLY_BY_MAX) return json({ error: `Слишком длинное имя by: не больше ${REPLY_BY_MAX} знаков.` }, { status: 400 });
    }
    const text = (b!.text as string).trim();
    let done: { q?: FileQuestion; reply?: QuestionReply; error?: string; status?: number };
    try {
      done = changeQuestions(QUESTIONS, (all: FileQuestion[]) => {
        const q = all.find((x) => x.id === id);
        if (!q || !isAQuestion(q)) return { error: "Нет такого вопроса.", status: 404 };
        if (q.state !== "answered") return { error: `На вопрос ещё нет ответа владельца (${q.state}).`, status: 409 };
        if (!isHis(q, answerKey.pub)) return { error: "Ответ владельца без верной подписи.", status: 409 };
        const entry: QuestionReply = { text, at: new Date(now()).toISOString(), ...(by ? { by } : {}) };
        q.replies = [...(repliesOf(q) as QuestionReply[]), entry];
        return { q, reply: entry };
      });
    } catch (e) {
      return json({ error: String(e instanceof Error ? e.message : e).slice(0, 160) }, { status: 503 });
    }
    if (!done.q || !done.reply) return json({ error: done.error }, { status: done.status });
    emitEvent({ kind: "reply", task_id: done.q.task, actor: by || "lead", summary: `${by || "lead"} ответил в ${done.q.id}: «${text.slice(0, 120)}»` });
    readTheQuestions();
    tell();
    return json({ ok: true, id: done.q.id, reply: done.reply, replies: repliesOf(done.q) });
  }

  /** His answer stands with his other words, in the shape of a pick at the desk; `phone` is the signed record, so `isHis` proves the line alone. */
  async function keepHisWords(q: FileQuestion) {
    if (!cfg.wordsDir) return;
    const questions = [{ question: q.question, header: q.header, options: q.options, multiSelect: false }];
    const line = { at: q.answeredAt!.slice(0, 19) + "Z", kind: "phone", machine: false, questions, answer: { questions, answers: { [q.question]: q.words ?? q.answer }, annotations: {} }, phone: q };
    try {
      const p = Bun.spawn(["python3", KEEP_HIS_ANSWER, cfg.wordsDir], { stdin: Buffer.from(JSON.stringify(line)), stdout: "ignore", stderr: "pipe", timeout: 5_000 });
      const [why, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      if (code !== 0) throw new Error(why.trim().split("\n").at(-1) || "exit " + code);
    } catch (e) { console.error("[words] not kept: " + q.id + ": " + String(e).slice(0, 200)); }
  }

  async function body<T>(req: Request): Promise<T | null> {
    try { return (await req.json()) as T; } catch { return null; }
  }
  const sameOrigin = (req: Request) => req.headers.get("origin") === cfg.origin;
  const isAuthed = (req: Request) => store.aSessionHolds(cookieOf(req, COOKIE), now()) || bearerMatches(req, agentToken);

  async function auth(req: Request, path: string): Promise<Response> {
    if (req.method !== "POST" || !sameOrigin(req)) return json({ error: "Не тот запрос." }, { status: 403 });
    const t = now();
    for (const [k, c] of challenges) if (c.until < t) challenges.delete(k);
    const remember = (challenge: string, join?: string) => {
      const key = crypto.randomUUID();
      challenges.set(key, { challenge, until: t + 300_000, ...(join ? { join } : {}) });
      return aCookie(CHALLENGE, key, 300);
    };
    const asked = () => { const k = cookieOf(req, CHALLENGE); const c = k ? challenges.get(k) : undefined; if (k) challenges.delete(k); return c && c.until >= t ? c : null; };
    const s = store.read();

    if (path === "/auth/register/options") {
      const b = await body<{ link?: string }>(req);
      if (!b?.link || !store.aLinkHolds(b.link, t)) return json({ error: "Ссылка не действует: она на 15 минут и на один вход. Попросите новую." }, { status: 403 });
      const o = await generateRegistrationOptions({ rpName: "Meander", rpID: cfg.rpID, userName: "owner", userID: new TextEncoder().encode("owner"), attestationType: "none",
        excludeCredentials: s.passkeys.map((p) => ({ id: p.id, transports: p.transports })), authenticatorSelection: { residentKey: "required", userVerification: "required" } });
      return json(o, { headers: { "set-cookie": remember(o.challenge, b.link) } });
    }
    if (path === "/auth/register/verify") {
      const c = asked();
      const b = await body<{ response?: unknown }>(req);
      if (!c?.join || !b?.response) return json({ error: "Начните заново по ссылке." }, { status: 400 });
      try {
        const v = await verifyRegistrationResponse({ response: b.response as never, expectedChallenge: c.challenge, expectedOrigin: cfg.origin, expectedRPID: cfg.rpID, requireUserVerification: true });
        if (!v.verified) return json({ error: "Ключ не принят." }, { status: 400 });
        if (!store.useTheLink(c.join, t)) return json({ error: "Ссылка уже использована или истекла." }, { status: 403 });
        const k = v.registrationInfo.credential;
        store.change((x) => { x.passkeys.push({ id: k.id, publicKey: Buffer.from(k.publicKey).toString("base64url"), counter: k.counter, transports: k.transports }); });
        return json({ ok: true }, { headers: { "set-cookie": aCookie(COOKIE, store.aSession(t), 30 * 24 * 3600) } });
      } catch (e) {
        return json({ error: "Ключ не принят: " + String(e).slice(0, 120) }, { status: 400 });
      }
    }
    if (path === "/auth/login/options") {
      if (!s.passkeys.length) return json({ error: "Ключа ещё нет: войдите по ссылке из Telegram." }, { status: 403 });
      const o = await generateAuthenticationOptions({ rpID: cfg.rpID, allowCredentials: s.passkeys.map((p) => ({ id: p.id, transports: p.transports })), userVerification: "required" });
      return json(o, { headers: { "set-cookie": remember(o.challenge) } });
    }
    if (path === "/auth/login/verify") {
      const c = asked();
      const b = await body<{ response?: { id?: string } }>(req);
      const key = s.passkeys.find((p) => p.id === b?.response?.id);
      if (!c || !b?.response || !key) return json({ error: "Вход не удался. Попробуйте ещё раз." }, { status: 400 });
      try {
        const v = await verifyAuthenticationResponse({ response: b.response as never, expectedChallenge: c.challenge, expectedOrigin: cfg.origin, expectedRPID: cfg.rpID, requireUserVerification: true,
          credential: { id: key.id, publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")), counter: key.counter, transports: key.transports as never } });
        if (!v.verified) return json({ error: "Вход не удался." }, { status: 400 });
        store.change((x) => { const p = x.passkeys.find((q) => q.id === key.id); if (p) p.counter = v.authenticationInfo.newCounter; });
        return json({ ok: true }, { headers: { "set-cookie": aCookie(COOKIE, store.aSession(t), 30 * 24 * 3600) } });
      } catch (e) {
        return json({ error: "Вход не удался: " + String(e).slice(0, 120) }, { status: 400 });
      }
    }
    if (path === "/auth/logout") {
      store.endTheSession(cookieOf(req, COOKIE));
      return json({ ok: true }, { headers: { "set-cookie": aCookie(COOKIE, "", 0) } });
    }
    return json({ error: "Нет такого адреса." }, { status: 404 });
  }

  function aFile(name: string): Response {
    const f = Bun.file(join(cfg.pages.dir, name));
    const type = name.endsWith(".html") ? "text/html; charset=utf-8" : name.endsWith(".webmanifest") ? "application/manifest+json" : undefined;
    return new Response(f, { headers: { "cache-control": name.endsWith(".html") || name === "sw.js" ? "no-store" : "public, max-age=31536000, immutable", ...(type ? { "content-type": type } : {}) } });
  }

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    // Minimal public liveness (zero secrets, zero task titles)
    if (path === "/api/health" && req.method === "GET") {
      const t = now();
      const hosts = db.listHostMetrics();
      const facts = db.listFacts(t);
      const h = hosts.find((x) => x.host === "hetzner");
      const o = hosts.find((x) => x.host === "oracle");
      return json({
        ok: true,
        version: "2.0.0",
        db: "ok",
        hetzner_ok: h ? h.ok : false,
        oracle_ok: o ? o.ok : false,
        active_leases: db.listActiveLeases(t).length,
        active_slots: db.listActiveSlots(undefined, t).length,
        facts_stale: facts.filter((f) => f.status !== "fresh").length,
      });
    }

    if (path === "/signin" || path === "/join") return aFile("signin.html");
    if (path.startsWith("/auth/")) return auth(req, path);
    const name = path.slice(1);
    if (cfg.pages.publicFiles.has(name)) return aFile(name);

    // Machine API (strict Bearer token only — never CSRF cookie bypass)
    if (path === "/api/leases" && req.method === "POST") {
      if (!bearerMatches(req, agentToken)) return json({ error: "unauthorized" }, { status: 401 });
      const b = await body<{ lease_id?: string; task_id?: string; worker_id?: string; host?: string; kind?: string; pid?: number; cwd?: string; label?: string; ttl_s?: number }>(req);
      if (!b?.task_id || !b?.worker_id || !b?.kind || !LEASE_KINDS.includes(b.kind as LeaseKind)) {
        return json({ error: "required: task_id, worker_id, kind (" + LEASE_KINDS.join("|") + ")" }, { status: 400 });
      }
      const { lease, created } = db.claimOrBeatLease({
        lease_id: b.lease_id,
        task_id: b.task_id,
        worker_id: b.worker_id,
        host: b.host ?? "hetzner",
        kind: b.kind as LeaseKind,
        pid: typeof b.pid === "number" ? b.pid : null,
        cwd: b.cwd ?? null,
        label: b.label ?? null,
        ttl_s: b.ttl_s,
        now: now(),
      });
      if (created) emitEvent({ kind: "lease_started", task_id: lease.task_id, host: lease.host, actor: lease.worker_id, summary: `lease ${lease.kind}: ${lease.task_id} (${lease.host})`, data: { lease_id: lease.lease_id, label: lease.label } });
      tell();
      return json({ ok: true, lease, created });
    }

    if (path.startsWith("/api/leases/") && req.method === "DELETE") {
      if (!bearerMatches(req, agentToken)) return json({ error: "unauthorized" }, { status: 401 });
      const leaseId = decodeURIComponent(path.slice("/api/leases/".length));
      const released = db.releaseLease(leaseId, now());
      if (!released) return json({ error: "lease not found" }, { status: 404 });
      emitEvent({ kind: "lease_released", task_id: released.task_id, host: released.host, actor: released.worker_id, summary: `release ${released.kind}: ${released.task_id} (${released.host})`, data: { lease_id: released.lease_id } });
      tell();
      return json({ ok: true, lease: released });
    }

    if (path === "/api/slots/acquire" && req.method === "POST") {
      if (!bearerMatches(req, agentToken)) return json({ error: "unauthorized" }, { status: 401 });
      const b = await body<{ host?: string; kind?: string; task_id?: string; worker_id?: string; pid?: number; ttl_s?: number }>(req);
      if (!b?.kind || !SLOT_KINDS.includes(b.kind as SlotKind)) {
        return json({ error: "required: kind (" + SLOT_KINDS.join("|") + ")" }, { status: 400 });
      }
      const requestedHost = b.host === "hetzner" || b.host === "oracle" ? b.host : "auto";
      const t = now();
      db.reapExpiredSlots(t);
      const hosts = db.listHostMetrics();
      const hetzner = hosts.find((x) => x.host === "hetzner") ?? null;
      const oracle = hosts.find((x) => x.host === "oracle") ?? null;
      const hSlots = db.listActiveSlots("hetzner", t);
      const oSlots = db.listActiveSlots("oracle", t);
      const verdict = admitSlot({ requestedHost, kind: b.kind as SlotKind, hetzner, oracle, hetznerSlots: hSlots, oracleSlots: oSlots, now: t });
      if (!verdict.allowed || !verdict.host) {
        emitEvent({ kind: "slot_denied", task_id: b.task_id ?? null, host: requestedHost, actor: b.worker_id ?? null, summary: `slot denied (${b.kind}): ${verdict.reason}` });
        return json({ ok: false, allowed: false, reason: verdict.reason }, { status: 429 });
      }
      const ttlMs = Math.max(15, Math.min(3600, Math.round(b.ttl_s ?? 600))) * 1000;
      const slot: SlotRow = {
        slot_id: crypto.randomUUID(),
        host: verdict.host,
        kind: b.kind as SlotKind,
        task_id: b.task_id ?? null,
        worker_id: b.worker_id ?? null,
        pid: typeof b.pid === "number" ? b.pid : null,
        acquired_at: t,
        heartbeat_at: t,
        expires_at: t + ttlMs,
      };
      db.insertSlot(slot);
      emitEvent({ kind: "slot_acquired", task_id: slot.task_id, host: slot.host, actor: slot.worker_id, summary: `slot ${slot.kind} → ${slot.host} (${verdict.reason})`, data: { slot_id: slot.slot_id } });
      tell();
      return json({ ok: true, allowed: true, host: slot.host, slot, reason: verdict.reason });
    }

    if (path === "/api/slots/release" && req.method === "POST") {
      if (!bearerMatches(req, agentToken)) return json({ error: "unauthorized" }, { status: 401 });
      const b = await body<{ slot_id?: string }>(req);
      if (!b?.slot_id) return json({ error: "required: slot_id" }, { status: 400 });
      const released = db.releaseSlot(b.slot_id);
      if (!released) return json({ ok: false, error: "slot not found" }, { status: 404 });
      emitEvent({ kind: "slot_released", task_id: released.task_id, host: released.host, actor: released.worker_id, summary: `slot freed ${released.kind} (${released.host})` });
      tell();
      return json({ ok: true, slot: released });
    }

    if (path === "/api/events/emit" && req.method === "POST") {
      if (!bearerMatches(req, agentToken)) return json({ error: "unauthorized" }, { status: 401 });
      const b = await body<{ kind?: string; task_id?: string; host?: string; actor?: string; summary?: string; data?: Record<string, unknown> }>(req);
      if (!b?.kind || !b?.summary) return json({ error: "required: kind, summary" }, { status: 400 });
      const row = emitEvent({ kind: b.kind, task_id: b.task_id ?? null, host: b.host ?? null, actor: b.actor ?? "agent", summary: b.summary, data: b.data ?? null });
      tell();
      return json({ ok: true, event: row });
    }

    if (path === "/api/tasks/sync" && req.method === "POST") {
      if (!bearerMatches(req, agentToken)) return json({ error: "unauthorized" }, { status: 401 });
      seen = "";
      const changed = readThePlan();
      if (lastPlanViolations.length) {
        tell();
        return json({ ok: false, error: "PLAN CHANGED", violations: lastPlanViolations, count: view.tasks.length }, { status: 409 });
      }
      if (changed) { emitEvent({ kind: "plan_sync", actor: "api", summary: `tasks synced (${view.tasks.length})` }); tell(); }
      return json({ ok: true, count: view.tasks.length });
    }

    const stepsMatch = path.match(/^\/api\/tasks\/([^/]+)\/steps$/);
    if (stepsMatch && req.method === "POST") {
      if (!bearerMatches(req, agentToken)) return json({ error: "unauthorized" }, { status: 401 });
      const taskId = decodeURIComponent(stepsMatch[1]!);
      const b = await body<{ steps?: unknown }>(req);
      if (!Array.isArray(b?.steps)) return json({ error: "required: steps (array)" }, { status: 400 });
      try {
        const updated = db.updateTaskSteps(taskId, stepsOf(b.steps), now());
        if (!updated) return json({ ok: false, error: "task not found" }, { status: 404 });
        view.tasks = db.listTasks();
        emitEvent({ kind: "task_steps_updated", task_id: taskId, actor: "api", summary: `steps updated: ${taskId}` });
        tell();
        return json({ ok: true, task: updated });
      } catch (e) {
        if (e instanceof PlanChangedError) {
          emitEvent({ kind: "plan_changed", task_id: taskId, actor: "api", summary: e.message, data: { violations: e.violations } });
          return json({ ok: false, error: "PLAN CHANGED", detail: e.message, violations: e.violations }, { status: 409 });
        }
        throw e;
      }
    }

    const replyMatch = path.match(/^\/api\/questions\/([^/]+)\/reply$/);
    if (replyMatch && req.method === "POST") {
      if (!bearerMatches(req, agentToken)) return json({ error: "unauthorized" }, { status: 401 });
      let id = "";
      try { id = decodeURIComponent(replyMatch[1]!); } catch { return json({ error: "Нет такого вопроса." }, { status: 400 }); }
      return replyToQuestion(req, id);
    }

    // An answer to a question is the owner's word: only his own signed-in browser gives it. The machine's token, which every
    // program of this box can read, opens every other route and never this one.
    if (path === "/api/answer" && req.method === "POST") {
      if (req.headers.has("authorization") || !store.aSessionHolds(cookieOf(req, COOKIE), now())) return json({ error: "Нужен вход." }, { status: 401 });
      if (!sameOrigin(req)) return json({ error: "Не тот запрос." }, { status: 403 });
      return answer(req);
    }

    if ((path === "/api/ship-now/options" || path === "/api/ship-now/verify" || path === "/api/ship-now/cancel") && req.method === "POST") {
      return shipNowRoute(req, path);
    }

    // The gate: every other route needs a valid browser session OR bearer token.
    if (!isAuthed(req)) {
      if (req.method === "GET" && (path === "/" || path === "/index.html")) return Response.redirect(cfg.origin + "/signin", 302);
      return json({ error: "Нужен вход." }, { status: 401 });
    }

    if (path === "/" || path === "/index.html") return aFile("app.html");
    if (/^[\w.-]+$/.test(name) && !name.startsWith(".") && existsSync(join(cfg.pages.dir, name))) return aFile(name);

    if (path === "/api/state") { refreshDynamicView(); return json(view); }
    if (path === "/api/waiting" && req.method === "GET") {
      refreshDynamicView();
      const t = now();
      return json(
        buildWaitingSnapshot({
          tasks: view.tasks,
          words: view.words,
          questions: view.questions,
          gatesPrs: view.gatesPrs,
          shipNow: view.shipNow,
          facts: view.facts,
          taskCreatedAt,
          taskFirstSeenAt: db.getTaskFirstSeenMap(),
          origin: cfg.origin,
          now: t,
        }),
      );
    }
    if (path === "/api/metrics") {
      const t = now();
      return json({ ok: true, at: t, hosts: db.listHostMetrics(), slots: db.listActiveSlots(undefined, t), facts: db.listFacts(t) });
    }
    if (path === "/api/leases" && req.method === "GET") return json({ ok: true, leases: db.listActiveLeases(now()) });
    if (path === "/api/slots" && req.method === "GET") return json({ ok: true, slots: db.listActiveSlots(undefined, now()) });
    if (path === "/api/facts" && req.method === "GET") return json({ ok: true, facts: db.listFacts(now()) });
    if (path === "/api/events/recent" && req.method === "GET") {
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100));
      const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
      return json({ ok: true, events: db.listEvents(limit, after) });
    }
    if (path === "/api/push/key") return json({ key: cfg.vapidPublic ?? null });

    if (path === "/events") {
      let me: ReadableStreamDefaultController<Uint8Array> | null = null;
      let ping: ReturnType<typeof setInterval> | null = null;
      return new Response(new ReadableStream<Uint8Array>({
        start(c) {
          me = c;
          phones.add(c);
          refreshDynamicView();
          c.enqueue(new TextEncoder().encode("retry: 3000\ndata: " + JSON.stringify(view) + "\n\n"));
          ping = setInterval(() => { try { c.enqueue(new TextEncoder().encode(": ping\n\n")); } catch {} }, 25_000);
        },
        cancel() { if (me) phones.delete(me); if (ping) clearInterval(ping); },
      }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
    }

    if (path === "/api/events") {
      let me: ReadableStreamDefaultController<Uint8Array> | null = null;
      let ping: ReturnType<typeof setInterval> | null = null;
      return new Response(new ReadableStream<Uint8Array>({
        start(c) {
          me = c;
          eventClients.add(c);
          c.enqueue(new TextEncoder().encode("retry: 2000\n: connected\n\n"));
          ping = setInterval(() => { try { c.enqueue(new TextEncoder().encode(": ping\n\n")); } catch {} }, 20_000);
        },
        cancel() { if (me) eventClients.delete(me); if (ping) clearInterval(ping); },
      }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
    }

    if (req.method === "POST") {
      if (!sameOrigin(req) && !bearerMatches(req, agentToken)) return json({ error: "Не тот запрос." }, { status: 403 });
      if (path === "/api/press") {
        const b = await body<{ kind?: string; id?: string }>(req);
        if (!b?.id || !PRESSES.includes(b.kind as never) || !view.tasks.some((t) => t.id === b.id)) return json({ error: "Нет такой задачи или кнопки." }, { status: 400 });
        return press({ kind: b.kind as Press["kind"], id: b.id });
      }
      if (path === "/api/say") {
        const b = await body<{ kind?: string; id?: string }>(req);
        const t = view.tasks.find((x) => x.id === b?.id);
        if (!t || (b?.kind !== "unclear" && b?.kind !== "ask") || (b.kind === "ask" && !waitsForHim(t, view.questions))) return json({ error: "Нет такой задачи или кнопки." }, { status: 400 });
        if (b.kind === "ask") askTheLead(t);
        else {
          append(theStillUnclearMessage(cfg.who, t));
          emitEvent({ kind: "say", task_id: t.id, actor: cfg.who.owner, summary: `${cfg.who.owner}: ${b.kind} «${t.title}»` });
        }
        tell();
        return json({ ok: true });
      }
      if (path === "/api/push/subscribe") {
        const b = await body<{ endpoint?: string; keys?: { p256dh?: string; auth?: string } }>(req);
        if (!b?.endpoint?.startsWith("https://") || !b.keys?.p256dh || !b.keys.auth) return json({ error: "Нет подписки." }, { status: 400 });
        store.change((s) => { s.subscriptions = [...s.subscriptions.filter((x) => x.endpoint !== b.endpoint), { endpoint: b.endpoint!, keys: { p256dh: b.keys!.p256dh!, auth: b.keys!.auth! } }]; });
        return json({ ok: true });
      }
    }
    return json({ error: "Нет такого адреса." }, { status: 404 });
  }

  return { fetch, view, store, db, readThePlan, readTheQuestions, readTheShipNow, syncGatesPrs, readTheCores, takeTheLive, tell, emitEvent, refreshDynamicView, aLook, setConflicts: (ids: string[]) => { view.conflicts = ids; } };
}
