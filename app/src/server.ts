/**
 * Meander: «План Tommos» on the owner's phone, the pane of the lead's session as a web app. Bun only.
 *
 * One process: it reads the plan's files (tasks.json and the owner's file of approvals every 2 s, cores.json every 2 s), runs the pane's own
 * plan-live.mjs every 10 s (one runner here, never one per phone), and sends each new look to the phones by
 * Server-Sent Events. A press writes the file of approvals as the pane does (the four lists, every other field kept); a press that
 * speaks to the lead appends one line {at, text} with the pane's own words to presses.jsonl, which the pane reads.
 * A push goes to the phone by the rule of push-rule.ts. Every route but the sign-in page and what it needs to load
 * needs the session: a passkey, made only through a one-time link sent to the owner by the courier.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { type Who, boxOf, theDeclineMessage, liveOf, theFileAfter, theOrderMessage, theQuestionMessage, theStillUnclearMessage, soonAfter, tasksOf, approvalsOf, type Live, type Press, type Task, type Words } from "./plan";
import { ThePushRule, type APush } from "./push-rule";
import { Store } from "./store";

export type Config = {
  planDir: string;
  /** The file of approvals the owner's presses write, in planDir. */
  approvalsFile: string;
  /** Whose presses, and which lead session they are passed to, in the words sent to the lead. */
  who: Who;
  stateDir: string;
  rpID: string;
  origin: string;
  /** The built pages (dist/), and which of their files the sign-in page needs. */
  pages: { dir: string; publicFiles: Set<string> };
  now?: () => number;
  /** Sends one push to every phone; null in a test. */
  send?: ((p: APush) => Promise<void>) | null;
  /** The VAPID public key the phone subscribes with. */
  vapidPublic?: string;
};

const COOKIE = "plan_session";
const CHALLENGE = "plan_challenge";
const PRESSES = ["approve", "drop", "works", "pause", "start", "up", "down", "decline", "restore"] as const;

export function cookieOf(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=") || null;
  }
  return null;
}
const aCookie = (name: string, value: string, maxAge: number) => `${name}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
const json = (v: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(v), { ...init, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...(init.headers ?? {}) } });

export function theApp(cfg: Config) {
  const now = cfg.now ?? Date.now;
  const store = new Store(cfg.stateDir);
  const TASKS = join(cfg.planDir, "tasks.json"), APPROVALS = join(cfg.planDir, cfg.approvalsFile), CORES = join(cfg.planDir, "cores.json"), PRESSES_FILE = join(cfg.planDir, "presses.jsonl");
  const view: { tasks: Task[]; words: Words; live: Live; error: string; conflicts: string[] } = { tasks: [], words: { approved: [], paused: [], started: [], checked: [], declined: [] }, live: { at: "", error: "", tasks: {} }, error: "", conflicts: [] };
  const phones = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const rule = new ThePushRule();
  const challenges = new Map<string, { challenge: string; until: number; join?: string }>();
  let seen = "";
  let pending: ReturnType<typeof setTimeout> | null = null;

  const tell = () => {
    const line = new TextEncoder().encode("data: " + JSON.stringify(view) + "\n\n");
    for (const c of phones) { try { c.enqueue(line); } catch { phones.delete(c); } }
  };
  const aLook = async () => {
    const push = rule.observe({ tasks: view.tasks, words: view.words, live: view.live, conflicts: new Set(view.conflicts) }, now());
    if (push && cfg.send) await cfg.send(push).catch((e) => console.error("[push] not sent:", String(e).slice(0, 160)));
  };

  /** tasks.json and the file of approvals, as the pane reads them. */
  function readThePlan(): boolean {
    try {
      const t = readFileSync(TASKS, "utf8");
      const y = existsSync(APPROVALS) ? readFileSync(APPROVALS, "utf8") : '{"approved":[]}';
      if (t + y === seen) return false;
      view.tasks = tasksOf(t);
      view.words = approvalsOf(y);
      view.error = "";
      seen = t + y;
    } catch (e) {
      seen = "";
      view.error = "План не прочитан: " + String(e).slice(0, 120);
    }
    return true;
  }
  function readTheCores(): boolean {
    try {
      const box = boxOf(JSON.parse(readFileSync(CORES, "utf8")));
      if (!box || JSON.stringify(box) === JSON.stringify(view.live.box)) return false;
      view.live = { ...view.live, box };
      return true;
    } catch { return false; }
  }
  function takeTheLive(stdout: string) {
    const l = liveOf(stdout);
    view.live = { ...l, box: view.live.box ?? l.box };
  }
  function append(text: string) {
    appendFileSync(PRESSES_FILE, JSON.stringify({ at: new Date(now()).toISOString(), text }) + "\n");
  }

  async function press(p: Press): Promise<Response> {
    const before = existsSync(APPROVALS) ? readFileSync(APPROVALS, "utf8") : null;
    const { text, words } = theFileAfter(before, p, view.tasks, new Date(now()).toISOString());
    const tmp = APPROVALS + ".phone.tmp";
    writeFileSync(tmp, text);
    renameSync(tmp, APPROVALS);
    view.words = words;
    seen = "";
    // «Отказ» speaks to the lead at once, as the pane does; the order message still follows it.
    if (p.kind === "decline") append(theDeclineMessage(cfg.who, view.tasks.find((t) => t.id === p.id)!));
    // The order message follows the last press, as the pane's does: a new press puts it off.
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => { pending = null; append(theOrderMessage(cfg.who, view.tasks, view.words)); }, soonAfter(p));
    tell();
    return json({ ok: true, words });
  }

  async function body<T>(req: Request): Promise<T | null> {
    try { return (await req.json()) as T; } catch { return null; }
  }
  const sameOrigin = (req: Request) => req.headers.get("origin") === cfg.origin;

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
    if (path === "/signin" || path === "/join") return aFile("signin.html");
    if (path.startsWith("/auth/")) return auth(req, path);
    const name = path.slice(1);
    if (cfg.pages.publicFiles.has(name)) return aFile(name);

    // The gate: every other route needs the session.
    if (!store.aSessionHolds(cookieOf(req, COOKIE), now())) {
      if (req.method === "GET" && (path === "/" || path === "/index.html")) return Response.redirect(cfg.origin + "/signin", 302);
      return json({ error: "Нужен вход." }, { status: 401 });
    }
    if (path === "/" || path === "/index.html") return aFile("app.html");
    // The app's own built files, behind the gate: a name of the pages' folder only, never a path out of it.
    if (/^[\w.-]+$/.test(name) && !name.startsWith(".") && existsSync(join(cfg.pages.dir, name))) return aFile(name);
    if (path === "/api/state") return json(view);
    if (path === "/api/push/key") return json({ key: cfg.vapidPublic ?? null });
    if (path === "/events") {
      let me: ReadableStreamDefaultController<Uint8Array> | null = null;
      let ping: ReturnType<typeof setInterval> | null = null;
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { me = c; phones.add(c); c.enqueue(new TextEncoder().encode("retry: 3000\ndata: " + JSON.stringify(view) + "\n\n")); ping = setInterval(() => { try { c.enqueue(new TextEncoder().encode(": ping\n\n")); } catch {} }, 25_000); },
        cancel() { if (me) phones.delete(me); if (ping) clearInterval(ping); },
      }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
    }
    if (req.method === "POST") {
      if (!sameOrigin(req)) return json({ error: "Не тот запрос." }, { status: 403 });
      if (path === "/api/press") {
        const b = await body<{ kind?: string; id?: string }>(req);
        if (!b?.id || !PRESSES.includes(b.kind as never) || !view.tasks.some((t) => t.id === b.id)) return json({ error: "Нет такой задачи или кнопки." }, { status: 400 });
        return press({ kind: b.kind as Press["kind"], id: b.id });
      }
      if (path === "/api/say") {
        const b = await body<{ kind?: string; id?: string }>(req);
        const t = view.tasks.find((x) => x.id === b?.id);
        if (!t || (b?.kind !== "unclear" && b?.kind !== "ask") || (b.kind === "ask" && !t.asks.length)) return json({ error: "Нет такой задачи или кнопки." }, { status: 400 });
        append(b.kind === "ask" ? theQuestionMessage(cfg.who, t) : theStillUnclearMessage(cfg.who, t));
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

  return { fetch, view, store, readThePlan, readTheCores, takeTheLive, tell, aLook, setConflicts: (ids: string[]) => { view.conflicts = ids; } };
}
