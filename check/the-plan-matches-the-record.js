#!/usr/bin/env node
// The plan pane is the owner's one source of truth. This compares each task with the record and prints every mismatch.
// Run by the lead at each check; a mismatch is fixed at once. No network writes.
const { execSync } = require("child_process");
const fs = require("fs");
// The settings of this box: ~/.config/meander/config.json (or MEANDER_CONFIG), as meander.config.example.json shows.
const C = JSON.parse(fs.readFileSync(process.env.MEANDER_CONFIG || require("path").join(require("os").homedir(), ".config/meander/config.json"), "utf8"));
const PL = C.planDir;
const STATE = C.stateDir || require("path").join(require("os").homedir(), ".local/state/meander");
(async () => {
// The Meander daemon (record.mjs, plan-live.mjs) is the record of the plan: PRs join tasks by «Task: <id>» (joined.json); «line», «nag», «working», done are computed. Read the same, import its functions.
const { holdsNag, workedNow, heldWhy } = await import(PL + "/record.mjs");
const { hasCondition } = await import(PL + "/steps.mjs");
// The turn by the same count as the hook of Agent (the-turn.mjs over the record of busy that plan-live wrote).
const { theTurn, countOf } = await import(PL + "/the-turn.mjs");
const T = JSON.parse(fs.readFileSync(PL + "/tasks.json", "utf8"));
const J = (() => { try { return JSON.parse(fs.readFileSync(STATE + "/joined.json", "utf8")); } catch { return {}; } })();
for (const t of T) if (J[t.id]) t.prs = [...new Set([...(t.prs || []), ...J[t.id]])];
let live = { tasks: {} };
try { live = JSON.parse(execSync("node " + PL + "/plan-live.mjs", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000 })); } catch {}
const LT = (t) => live.tasks?.[t.id];
// A computed line «Ждёт: …» or «Сборщик работает»: someone or something works it (the daemon's own nag).
const computed = (t) => { const x = LT(t); return !!x && !x.nag; }; // nag = nothing written now (builder, front, gate) and no «Ждёт:» line
const sh = (c) => execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
// REST, not GraphQL: the GraphQL limit runs out on busy days (3 Dec 14:34).
const open = JSON.parse(sh("gh api 'repos/" + C.repo + "/pulls?state=open&per_page=100'")).map((p) => ({ number: p.number, title: p.title, updatedAt: p.updated_at, isDraft: p.draft, author: { login: p.user && p.user.login } }));
// A «prs» entry that is no PR of this repo is never put in a command line.
const ownPr = (x) => { const s = typeof x === "number" ? String(x) : typeof x === "string" ? x.trim() : ""; const m = /^(?:(?:([\w.-]+)\/)?([\w.-]+)#|#)?([1-9][0-9]*)$/.exec(s); const [o, r] = C.repo.split("/"); return m && (!m[2] || (m[2] === r && (!m[1] || m[1] === o))) ? Number(m[3]) : null; };
const state = {};
for (const t of T) for (const n of (t.prs || []).map(ownPr).filter(Boolean)) if (!(n in state)) {
  try { const p = JSON.parse(sh(`gh api repos/${C.repo}/pulls/${n}`)); state[n] = { state: p.merged_at ? "MERGED" : p.state === "open" ? "OPEN" : "CLOSED", updatedAt: p.updated_at, mergedAt: p.merged_at }; } catch { state[n] = { state: "UNKNOWN" }; }
}
const now = Date.now(), H = 3600e3, out = [];
const inPlan = new Set(T.flatMap((t) => [...(t.prs || []), ...(t.carried || [])]).map(ownPr).filter(Boolean));
for (const p of open) {
  if (/dependabot/i.test(p.author?.login || "")) continue;
  if (!inPlan.has(p.number)) out.push(`PR #${p.number} is open and in no task: ${p.title.slice(0, 70)}`);
}
// Yura, 10 Dec 2026 16:57: «почему меандр не отражает твоих работ?» The day's work stood in a task he had taken off the pane.
for (const t of T) {
  if (!t.offScreen || t.status === "done") continue;
  const hidden = (t.prs || []).map(ownPr).filter(Boolean).filter((n) => state[n]?.state === "OPEN" || now - Date.parse(state[n]?.mergedAt || 0) < 24 * H);
  if (hidden.length) out.push(`${t.id}: is off the pane, and work of today stands in it (${hidden.map((n) => "#" + n).join(", ")}): give that work a task he sees`);
}
for (const t of T) {
  if (t.status === "done" && (t.asks || []).length) out.push(`${t.id}: asks and is done: the pane shows no «Задать вопрос» on a done task`);
  if (!["new", "running", "blocked", "done"].includes(t.status)) out.push(`${t.id}: status «${t.status}» is not one the pane knows (new, running, blocked, done): the pane shows it as «ждёт очереди»`);
  const prs = (t.prs || []).map(ownPr).filter(Boolean).map((n) => ({ n, ...state[n] }));
  const openPrs = prs.filter((p) => p.state === "OPEN");
  // 17 Dec: a task the daemon reads (LT) is closed by the daemon when its steps are proven; the PRs of earlier runs (joined.json) are not its PRs.
  if (t.status === "running" && prs.length && !openPrs.length && !(t.left || []).length && !computed(t) && !LT(t) && !/сборщик|фронт|скрипт|Wintermute|Pond|\bя\b/i.test(t.note || ""))
    out.push(`${t.id}: status running, but every PR is merged or closed (${prs.map((p) => "#" + p.n).join(", ")}): is it «check», or what work is left and who does it?`);
  if (t.status === "running" && !prs.length && !computed(t) && !/сборщик|фронт|Wintermute|Pond/i.test(t.note || ""))
    out.push(`${t.id}: status running with no PR and no owner named in its note`);
  if (t.status === "done" && openPrs.length && !t.doneAt)
    out.push(`${t.id}: status check, but PR open: ${openPrs.map((p) => "#" + p.n).join(", ")}`);
  if (t.status === "running" && openPrs.length && !/С \d\d:\d\d сборщик/.test(t.note || "") && openPrs.every((p) => now - Date.parse(p.updatedAt) > 4 * H))
    out.push(`${t.id}: running, but its open PRs did not move for 4 h (${openPrs.map((p) => "#" + p.n).join(", ")}): stalled?`);
}
// 3 Dec 16:20, Yuri: «если ты думаешь что меня что-то ждет - то это должен быть факт», and «работы больше суток не могут завершиться».
// (A) Nothing waits for Yuri unless it is a question he sees (asks): a line that says he waits is refused.
// (B) News of Wintermute not yet in the plan: unread letters, and inbox files from her newer than tasks.json.
// (C) A stall: an approved task, not paused, with work left, that nobody does now, while the cores are free.
//     A wait for the outside world is written as a left line that begins «Ждёт:» (the night, Google's answer, a person
//     outside); any other left line is work, and work with nobody on it is a stall.
const Y = (() => { try { return JSON.parse(fs.readFileSync(PL + "/yuri.json", "utf8")); } catch { return { approved: [], paused: [] }; } })();
const YURI_WAITS = /(ваш(его|ему|е|и|ей)?\s+(код|ответ|утвержден|решени|нажати|слов)|ждёт вас|ждут вас|по вашему коду|за вами|Юрий должен|ждёт Юри)/i;
for (const t of T) {
  if (t.status === "done") continue;
  const said = (t.left || []).filter((s) => YURI_WAITS.test(s));
  if (said.length && !(t.asks || []).length) out.push(`${t.id}: says Yuri waits («${said[0].slice(0, 70)}»), with no question in the pane: ask him (asks) or make it a fact that is no wait of his`);
}
const MAIL = (C.mailDir || "/home/claude/projects/agents/mail") + "/" + (C.leadMailbox || "tommos-dev") + "/new";
const unread = (() => { try { return fs.readdirSync(MAIL).filter((f) => f.endsWith(".md")); } catch { return []; } })();
if (unread.length) out.push(`${unread.length} unread letter(s) in tommos-dev/new: read them into the plan now (${unread.join(", ")})`);
const tasksAt = fs.statSync(PL + "/tasks.json").mtimeMs;
const IN = (C.repoDir || "/home/claude/projects/the-crm") + "/inbox";
for (const f of fs.readdirSync(IN).filter((f) => /from-wintermute/.test(f))) {
  if (fs.statSync(IN + "/" + f).mtimeMs > tasksAt) out.push(`Wintermute's file is newer than the plan: inbox/${f}: read it into its task`);
}
let busy = 100;
try { busy = JSON.parse(fs.readFileSync(PL + "/cores.json", "utf8")).busy3 ?? 100; } catch {}
// Yuri, 9 Dec 2026 13:59: «Верхняя задача в списке должна работать, и пока она не закончится, других не брать; при явно свободных ядрах — две верхние. Другие можно временно включать, только если первая ждёт моего ввода или ещё чего-то. Первая никогда не ждёт вторую.»
const byId = new Map(T.map((t) => [t.id, t]));
const order = (Y.approved || []).map((id) => byId.get(id)).filter((t) => t && t.status !== "done");
const waitsOnOthers = (t) => (/^(Ждёт:|Фронт:|Идут тесты|Идёт ревью)/.test((((live || {}).tasks || {})[t.id] || {}).line || "")) || ((t.left || []).length > 0 && (t.left || []).every((s) => /^(Ждёт:|Фронт:)/.test(s.trim())));
// Yuri, 14:34: while the cores are free, the next task of the list joins the turn. 17 Dec: the turn is counted here as the hook
// counts it (the-turn.mjs, the record of busy plan-live wrote), never read from cores.json, which lagged a stopped builder.
const counted = live.busy && typeof live.busy === "object" ? live.busy : null;
if (!counted) out.push("the turn could not be counted: plan-live gave no record of busy (its run failed); the lines of the turn below read the top task only");
const turnRead = theTurn({ approved: Y.approved || [], paused: Y.paused || [], tasks: T, now, busy: counted || {} });
const turn = counted ? order.filter((t) => turnRead.turn.includes(t.id)) : order.slice(0, 1);
const inTurn = new Set(turn.map((t) => t.id));
// Yuri, 9 Dec 2026 16:03: «почему вторую задачу нельзя было разложить на подзадачи и выполнять на 10 ядрах тоже?» With the cores free, the top task that works with one builder or none is split into parallel parts.
{ const hm = new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' }); const quiet = hm >= '02:25' && hm < '03:45'; /* Yuri 14 Nov: nothing heavy 02:25–03:45 London */ const top = turn.find((t) => !waitsOnOthers(t)); if (!quiet && top && busy < 50 && !workedNow(LT(top))) /* 17 Dec 12:37: «no builder» while one was alive: the record says who works, never the hand field «agents» */ console.log(top.id + ": the cores are " + (100 - busy) + "% free and the top task has no builder: split it into independent parts (builders on Sonnet, Yuri 9 Dec 16:45; builders run no typecheck) and start a builder on each now"); }

for (const t of order) {
  const lt = LT(t), doing = lt ? !lt.nag : false;
  const work = (t.left || []).filter((s) => !/^(Ждёт:|Фронт:)/.test(s.trim()));
  if (inTurn.has(t.id)) { if (work.length && !doing) out.push(`${t.id}: IN TURN (${order.indexOf(t) + 1}) and nobody works it: start its next step now («${work[0].slice(0, 60)}»)`); }
  // Yuri, 9 Dec 14:34: «если две работают и капасити есть — берёшь следующую в списке». Out of turn is stopped only when the cores are busy.
  // 17 Dec: «a builder works it» is the record's live builder (busy.mjs), never a gate run, a tree or the hand field «agents».
  else if (counted && busy >= 50) {
    const b = (counted[t.id] || []).find((r) => r.kind === "builder");
    const above = turnRead.order.indexOf(t.id) < 0 ? "it is on Hold" : turnRead.order.slice(0, turnRead.order.indexOf(t.id)).map((id) => `«${id}» (${turnRead.order.indexOf(id) + 1}): ${countOf(byId.get(id), now, counted).said}`).join?.("; ") ?? "";
    if (b) out.push(`${t.id}: OUT OF TURN (${order.indexOf(t) + 1}) and a ${b.text} works it; above it: ${above} — stop it`);
  }
}
// Yura, 8 Dec 14:36: «он явно отстает в этом окне и поэтому бесполезен». The words of a running task (note, «Ждёт:», steps) are
// the lead's to keep true: a running task whose words were not rewritten for 3 hours is a line here (textAt, written by setTask).
for (const t of T) {
  if (t.status === "done") continue;
  // 15 Dec 20:52 (Yura): a task whose line the daemon computes (open PR, builder, ask) needs no hand; only a task with none of them is idle, and the line stands.
  if (computed(t)) continue;
  const at = t.textAt ? Date.parse(t.textAt) : 0;
  if (now - at > 3 * H) out.push(`${t.id}: its words are ${at ? Math.round((now - at) / H) + " h" : "never"} old: rewrite note, «Ждёт:» and steps to what is true now`);
}
// Yuri, 9 Dec 2026: «задачи, которые выполняются за час, не должны длиться неделями». Every running task carries «due» (ISO), set by the lead when it starts, in hours. Past due: name the cause, split it, start every part at once.
for (const t of T) {
  if (t.status !== "running" || !inTurn.has(t.id)) continue;
  if (!t.due) { out.push(`${t.id}: no «due»: set it in hours from now and start every part that needs no other part's output`); continue; }
  const late = Date.now() - Date.parse(t.due);
  if (late > 0) out.push(`${t.id}: past its due by ${Math.round(late / 36e5 * 10) / 10} h: name the cause to Yuri, split it, start every part at once`);
}

// Yuri, 9 Dec 2026, 19:44: «ты же должен решать задачи в порядке приоритета с максимальной продуктивностью, но ты продолжаешь их откладывать. ПОЧЕМУ????»
// The lead wrote «числа утром 10.12» on the top task: a wait for a later hour that nothing in the world needed. A «Ждёт:» line of a task in turn that names a later time
// stands only when it names the fact in the world that needs the time («факт: …») or Yuri's own decision («решение Юры …»); else it is a postponement by the lead.
const LATER = /утр|завтра|вечер|сутк|через \d+|\b\d{1,2}\.12\b|morning|tomorrow|next day/i;
for (const t of T) {
  if (t.status === "done" || !inTurn.has(t.id)) continue;
  for (const w of (t.left || []).filter((s) => /^Ждёт:/.test(s.trim()))) {
    if (LATER.test(w) && !/факт:|решение Юры|Юра .*решил|Yuri decided/i.test(w)) out.push(`${t.id}: a wait for a later time that names no fact and no decision of Yuri («${w.slice(0, 70)}»): do now what can be done now, or write «факт: <what needs the time>»`);
  }
}

// Yuri, 14 Dec 2026, 16:46: «задача номер 2 в меандре ничего от меня не ждет и не спрашивает, хотя по факту ты пишешь что ждет… мы проебали день».
// A thing that waits for Yuri is a red line in the pane only through «asks». A task that waits for him with no «asks» hides the wait.
const YURI = /(^|[^а-яё])(ты|тебя|твой|твоя|твоё|твою|твоего|твоей|твоих|Юра|Юры|Юрой)([^а-яё]|$)|Yuri|Yura/i;
for (const t of T) {
  if (t.status === "done") continue;
  const asks = (t.asks || []).filter((a) => typeof a === "string" && a.trim());
  const words = [t.note || "", ...(Array.isArray(t.left) ? t.left : [t.left || ""])].join(" ");
  if (t.status === "blocked" && !asks.length && !(Array.isArray(t.left) && t.left.some((s) => /^Ждёт:/.test(String(s).trim())))) out.push(`${t.id}: «blocked» with no «asks»: write what waits and from whom, one short line per ask; a wait for Yuri is an ask`);
  if (!asks.length && /Ждёт/i.test(words) && YURI.test(words.split(/Ждёт/i).slice(1).join(" "))) out.push(`${t.id}: its words say it waits for Yuri, and «asks» is empty: put each thing he must do or answer into «asks»`);
  if (t.left != null && !Array.isArray(t.left)) out.push(`${t.id}: «left» is not a list of lines`);
}

// Yuri, 14 Dec 2026, 22:37: «почему я не знаю о том что три PR стоят и ждут моего слова???» — the gates took the label off #3561, #3563, #3572 at 20:08 («the session merges it with Yuri's word»), and the lead wrote «ждут очереди» for 2.5 h.
// Under autonomy that word is the lead's: a PR the gates did not merge is merged by the lead at once (scripts/merge), or its reason goes to Yuri as a question.
// 17 Dec: a PR whose merge the lead holds for a reason the record shows (a merge job armed for it, an open migration step of its task,
// a fresh «full» that names it) is no «merge it now».
const procs = (() => { try { return sh("ps -eo args").split("\n"); } catch { return []; } })();
for (const p of open) {
  if (p.isDraft) continue;
  const owner = T.find((t) => (t.prs || []).includes(p.number));
  if (heldWhy({ n: p.number, task: owner, liveSteps: owner && LT(owner) ? LT(owner).steps || [] : [], procs, now })) continue;
  try {
    const cs = JSON.parse(sh(`gh api 'repos/${C.repo}/issues/${p.number}/comments?per_page=100'`));
    const last = cs.filter((c) => /tommos-gates:merge-queue/.test(c.body || "")).pop();
    if (last && /did not merge/i.test(last.body)) out.push(`PR #${p.number}: the gates did not merge it (${(last.body.split("\n")[1] || "").slice(0, 110)}): merge it now with scripts/merge, or ask Yuri the same hour`);
  } catch {}
}

// Yuri, 15 Dec 2026, 12:51: «я хочу чтобы это работало постоянно как часы и не зависело от твоей памяти». A step of a running task proves itself from the record (pr+is, migration, mail, by:'yuri'); a step with none of them and not done is the lead's memory again.
for (const t of T) {
  if (t.status !== "running") continue;
  const bare = (t.steps || []).filter((s) => !s.done && !hasCondition(s));
  if (bare.length) out.push(`${t.id}: ${bare.length} step(s) with no condition from the record («${String(bare[0].label).slice(0, 50)}»): give each pr+is, migration, mail, nightly, or a worker (by: builder, front, a peer)`);
}

// Yuri, 15 Dec 2026, 13:25: «почему задачи в группе "Ждет вашего утверждения" исполняются?» — the lead wrote «runs» by hand on unapproved tasks. «runs» is computed by plan-live from the record, never written.
for (const t of T) if ((t.steps || []).some((s) => s.runs)) out.push(`${t.id}: a step carries «runs» written by hand: take it out; plan-live computes it for approved tasks only`);

console.log(out.length ? out.join("\n") : "the plan matches the record");
})();
