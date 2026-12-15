#!/usr/bin/env node
// Called by the lead's merge script the moment a PR is merged and its deploy is live: the plan pane changes at the event.
// The task that lists the PR gets «#N на бою с HH:MM»; when every PR of the task is merged and its «left» list is
// empty, the task becomes done («Готово, проверяй»). A PR in no task is written to the lead's alarm file.
const { execSync } = require("child_process"); const fs = require("fs");
// The settings of this box: ~/.config/meander/config.json (or MEANDER_CONFIG), as meander.config.example.json shows.
const C = JSON.parse(require("fs").readFileSync(process.env.MEANDER_CONFIG || require("path").join(require("os").homedir(), ".config/meander/config.json"), "utf8"));
const PL = C.planDir + "/tasks.json"; const n = Number(process.argv[2]);
const sh = (c) => execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const T = JSON.parse(fs.readFileSync(PL, "utf8"));
const hm = new Date().toLocaleTimeString("en-GB", { timeZone: C.timeZone || "UTC", hour: "2-digit", minute: "2-digit" });
const t = T.find((x) => (x.prs || []).includes(n));
if (!t) { fs.appendFileSync(C.alarmFile, hm + " #" + n + " merged and is in no task of the plan\n"); process.exit(0); }
const line = "#" + n + " на бою с " + hm + ".";
t.note = ((t.note || "").replace(new RegExp("#" + n + " на бою с \\d\\d:\\d\\d\\. ?"), "") + " " + line).trim();
const open = (t.prs || []).filter((p) => p !== n && JSON.parse(sh("gh pr view " + p + " --repo " + C.repo + " --json state")).state === "OPEN");
if (!open.length && !(t.left || []).length && t.status === "running") { t.status = "done"; t.doneAt = new Date().toISOString(); }
fs.writeFileSync(PL, JSON.stringify(T, null, 1));
console.log(t.id + ": " + t.status + " | " + line + (open.length ? " open: " + open.join(",") : "") + ((t.left || []).length ? " left: " + t.left.join("; ") : ""));
