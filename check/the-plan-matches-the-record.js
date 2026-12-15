#!/usr/bin/env node
// The plan pane is the owner's one source of truth. This compares each task with the record and prints every mismatch.
// Run by the lead at each check; a mismatch is fixed at once. No network writes.
const { execSync } = require("child_process");
const fs = require("fs");
// The settings of this box: ~/.config/meander/config.json (or MEANDER_CONFIG), as meander.config.example.json shows.
const C = JSON.parse(require("fs").readFileSync(process.env.MEANDER_CONFIG || require("path").join(require("os").homedir(), ".config/meander/config.json"), "utf8"));
const PL = C.planDir;
const T = JSON.parse(fs.readFileSync(PL + "/tasks.json", "utf8"));
const sh = (c) => execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const open = JSON.parse(sh(`gh pr list --state open --limit 100 --json number,title,updatedAt,isDraft,author --repo ${C.repo}`));
const state = {};
for (const t of T) for (const n of t.prs || []) if (!(n in state)) {
  try { state[n] = JSON.parse(sh(`gh pr view ${n} --repo ${C.repo} --json state,updatedAt,mergedAt`)); } catch { state[n] = { state: "UNKNOWN" }; }
}
const now = Date.now(), H = 3600e3, out = [];
const inPlan = new Set(T.flatMap((t) => [...(t.prs || []), ...(t.carried || [])]));
for (const p of open) {
  if (/dependabot/i.test(p.author?.login || "")) continue;
  if (!inPlan.has(p.number)) out.push(`PR #${p.number} is open and in no task: ${p.title.slice(0, 70)}`);
}
// An ask closes by itself from the record when it carries a proof ({sql}, {http, expect}, {pr, is}); one with none waits for the lead's hand.
for (const t of T) if (t.status !== "done" && (t.asks || []).some((a) => (typeof a === "string" ? a : a && a.text && !a.doneAt ? a.text : "").trim() && !(a && typeof a === "object" && a.proof))) out.push(`ask with no proof: ${t.id}`);
for (const t of T) {
  if (!["new", "running", "blocked", "done"].includes(t.status)) out.push(`${t.id}: status «${t.status}» is not one the pane knows (new, running, blocked, done): the pane shows it as «ждёт очереди»`);
  const prs = (t.prs || []).map((n) => ({ n, ...state[n] }));
  const openPrs = prs.filter((p) => p.state === "OPEN");
  if (t.status === "running" && prs.length && !openPrs.length && !(t.left || []).length && !/сборщик|фронт|скрипт|Wintermute|Pond|\bя\b/i.test(t.note || ""))
    out.push(`${t.id}: status running, but every PR is merged or closed (${prs.map((p) => "#" + p.n).join(", ")}): is it «check», or what work is left and who does it?`);
  if (t.status === "running" && !prs.length && !/сборщик|фронт|Wintermute|Pond/i.test(t.note || ""))
    out.push(`${t.id}: status running with no PR and no owner named in its note`);
  if (t.status === "done" && openPrs.length)
    out.push(`${t.id}: status check, but PR open: ${openPrs.map((p) => "#" + p.n).join(", ")}`);
  if (t.status === "running" && openPrs.length && !/С \d\d:\d\d сборщик/.test(t.note || "") && openPrs.every((p) => now - Date.parse(p.updatedAt) > 4 * H))
    out.push(`${t.id}: running, but its open PRs did not move for 4 h (${openPrs.map((p) => "#" + p.n).join(", ")}): stalled?`);
}
console.log(out.length ? out.join("\n") : "the plan matches the record");
