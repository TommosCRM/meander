/**
 * The service: builds the pages, runs the loops, sends the pushes, listens on 127.0.0.1:9350 behind a proxy that serves the
 * config's origin. Secrets live in secrets/ only (mode 0600): the VAPID keys and the app's state.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { join } from "node:path";
import * as webpush from "web-push";
import { theApp } from "./server";
import { theConfig } from "./config";
import type { APush } from "./push-rule";

const ROOT = join(import.meta.dir, "..");
const SECRETS = join(ROOT, "secrets");
const C = theConfig();
const PLAN = process.env.PLAN_DIR ?? C.planDir;
const ORIGIN = process.env.ORIGIN ?? C.origin;
const RP_ID = process.env.RP_ID ?? C.rpId;
const PORT = Number(process.env.PORT ?? 9350);
const STATE = process.env.STATE_DIR ?? SECRETS;
mkdirSync(SECRETS, { recursive: true, mode: 0o700 });

// The pages, built once at the start: two HTML entry points, and the files a phone installs the app by.
const DIST = join(ROOT, "dist");
rmSync(DIST, { recursive: true, force: true });
const built = await Bun.build({ entrypoints: [join(ROOT, "web/app.html"), join(ROOT, "web/signin.html")], outdir: DIST, minify: true });
if (!built.success) { console.error(built.logs.join("\n")); process.exit(1); }
cpSync(join(ROOT, "web/static"), DIST, { recursive: true });
// The manifest and the home-screen icon are the server's own files, not the bundle's: their lines join each page after the build.
for (const page of ["app.html", "signin.html"]) {
  const f = join(DIST, page);
  writeFileSync(f, readFileSync(f, "utf8").replace("</head>", '<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icons/icon-180.png"></head>'));
}
// What the sign-in page needs to load is open: its own files, the manifest, the service worker, the icons.
const signin = readFileSync(join(DIST, "signin.html"), "utf8");
const publicFiles = new Set<string>([...signin.matchAll(/(?:src|href)="\.?\/?([^"?#]+)"/g)].map((m) => m[1]!).filter((f) => !f.startsWith("http")));
for (const f of readdirSync(join(ROOT, "web/static"), { recursive: true }) as string[]) if (!f.endsWith("/") && existsSync(join(DIST, f)) && !f.match(/^icons$/)) publicFiles.add(f);

// VAPID: made once, kept in secrets/, never printed.
const VAPID = join(SECRETS, "vapid.json");
if (!existsSync(VAPID)) writeFileSync(VAPID, JSON.stringify(webpush.generateVAPIDKeys()), { mode: 0o600 });
const vapid = JSON.parse(readFileSync(VAPID, "utf8")) as { publicKey: string; privateKey: string };
// The contact of the pushes is the app's own address, also on a local run.
webpush.setVapidDetails(C.origin, vapid.publicKey, vapid.privateKey);

let app: ReturnType<typeof theApp>;
async function send(p: APush) {
  const s = app.store.read();
  const gone: string[] = [];
  await Promise.all(s.subscriptions.map(async (sub) => {
    try {
      await webpush.sendNotification(sub, JSON.stringify({ title: p.title, body: p.body }), { TTL: 3600, urgency: "high" });
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) gone.push(sub.endpoint);
      else console.error("[push]", code ?? "", String((e as Error).message).slice(0, 160));
    }
  }));
  if (gone.length) app.store.change((x) => { x.subscriptions = x.subscriptions.filter((y) => !gone.includes(y.endpoint)); });
}
app = theApp({ planDir: PLAN, approvalsFile: C.approvalsFile, who: { owner: C.owner, lead: C.leadSession }, stateDir: STATE, rpID: RP_ID, origin: ORIGIN, pages: { dir: DIST, publicFiles }, send, vapidPublic: vapid.publicKey });

// The loops: one runner for every phone.
app.readThePlan();
app.readTheCores();
setInterval(() => { const a = app.readThePlan(); const b = app.readTheCores(); if (a || b) { app.tell(); void app.aLook(); } }, 2000);
let busy = false;
async function theLive() {
  if (busy) return;
  busy = true;
  try {
    const p = Bun.spawn(["node", join(PLAN, "plan-live.mjs")], { stdout: "pipe", stderr: "pipe" });
    const killer = setTimeout(() => p.kill(), 25_000);
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    clearTimeout(killer);
    if (code !== 0) throw new Error("plan-live.mjs exit " + code);
    app.takeTheLive(out);
  } catch (e) {
    app.view.live = { ...app.view.live, error: "Живые данные не прочитаны: " + String(e).slice(0, 100) };
  } finally {
    busy = false;
    app.tell();
    void app.aLook();
  }
}
void theLive();
setInterval(theLive, 10_000);

// Conflicts: the pull requests of the approved tasks that GitHub says do not merge into main. Once a minute.
async function theConflicts() {
  const byPr = new Map<number, string>();
  const done = new Set(app.view.tasks.filter((t) => t.status === "done").map((t) => t.id));
  for (const t of app.view.tasks) if (app.view.words.approved.includes(t.id) && !done.has(t.id)) for (const n of t.prs) byPr.set(n, t.id);
  if (!byPr.size) { app.setConflicts([]); return; }
  const [owner, name] = C.repo.split("/");
  const q = "query{repository(owner:\"" + owner + "\",name:\"" + name + "\"){" + [...byPr.keys()].map((n) => "p" + n + ":pullRequest(number:" + n + "){state mergeable}").join(" ") + "}}";
  const p = Bun.spawn(["gh", "api", "graphql", "-f", "query=" + q], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) return;
  const repo = (JSON.parse(out).data?.repository ?? {}) as Record<string, { state: string; mergeable: string } | null>;
  const ids = new Set<string>();
  for (const [n, id] of byPr) { const pr = repo["p" + n]; if (pr?.state === "OPEN" && pr.mergeable === "CONFLICTING") ids.add(id); }
  app.setConflicts([...ids]);
  void app.aLook();
}
setInterval(() => void theConflicts().catch(() => {}), 60_000);
setTimeout(() => void theConflicts().catch(() => {}), 5000);

Bun.serve({ hostname: "127.0.0.1", port: PORT, fetch: app.fetch, idleTimeout: 0 });
console.log("План Tommos on 127.0.0.1:" + PORT + " for " + ORIGIN);
