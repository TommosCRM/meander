#!/usr/bin/env node
// Called by the lead's merge script the moment a PR is merged and its deploy is live: the plan pane changes at the event.
// The task that lists the PR gets «#N на бою с HH:MM», and a «left» item that says this PR goes live is gone. A PR in no task is
// written to the lead's alarm file. It never writes «done»: the daemon is the one writer of that field, and it closes a task only
// when every step is proven by the record (17 Dec 13:48: this script closed «subject-scope-worker-wireup» while its migration step
// was open; the lead applied the migration at 13:49).
const fs = require("fs");
// The settings of this box: ~/.config/meander/config.json (or MEANDER_CONFIG), as meander.config.example.json shows.
const C = JSON.parse(fs.readFileSync(process.env.MEANDER_CONFIG || require("path").join(require("os").homedir(), ".config/meander/config.json"), "utf8"));
const PL = C.planDir + "/tasks.json"; const n = Number(process.argv[2]);
const T = JSON.parse(fs.readFileSync(PL, "utf8"));
const hm = new Date().toLocaleTimeString("en-GB", { timeZone: C.timeZone || "UTC", hour: "2-digit", minute: "2-digit" });
const t = T.find((x) => (x.prs || []).includes(n));
if (!t) { fs.appendFileSync(C.alarmFile, hm + " #" + n + " merged and is in no task of the plan\n"); process.exit(0); }
const line = "#" + n + " на бою с " + hm + ".";
t.note = ((t.note || "").replace(new RegExp("#" + n + " на бою с \\d\\d:\\d\\d\\. ?"), "") + " " + line).trim();
// A left item that names this PR («#N на бою») is done now.
t.left = (t.left || []).filter((l) => !new RegExp("^#" + n + "\\b[^,;]*на бою").test(l));
fs.writeFileSync(PL + ".tmp", JSON.stringify(T, null, 1)); fs.renameSync(PL + ".tmp", PL);
console.log(t.id + ": " + t.status + " | " + line + ((t.left || []).length ? " left: " + t.left.join("; ") : "") + " | done is the daemon's");
