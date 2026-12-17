# Meander

Meander shows a team's plan of work to its owner, on the desktop beside an AI coding session and on the phone, and lets the
owner steer it: approve a task, put tasks in order, put one on Hold or start it again, mark a finished one as checked, or ask
the lead session a question. A task on Hold (its id in `paused`) waits for something outside the team: it stands in its own
group «Hold» under the approved list, with no number, out of the turn of the cores, and its row says its first «Ждёт: …» line
of `left` and offers «Запуск». It shows live what runs now: the pull requests, their tests and reviews, the deploys, and how busy the
machine's CPU is. It was made for the sessions that build Tommos.

The plan lives in a folder of plain files that Meander reads and writes:

| File | Written by | What it holds |
|---|---|---|
| `tasks.json` | the lead session | the tasks: id, title, status (`new`, `running`, `blocked`, `done`), note, steps, the questions for the owner, pull requests |
| the file of approvals (`approvalsFile` in the config) | the owner's presses only | `approved` (in order), `paused`, `started`, `checked` |
| `cores.json` | the CPU guard (`daemon/the-cores.mjs`) | how busy the CPU is, and which task it paused |
| `presses.jsonl` | the app | one line `{at, text}` for each press that speaks to the lead |

None of these files is in this repository.

## The parts

| Folder | What it is | How it runs |
|---|---|---|
| `app/` | The phone app (a PWA): the same sections, rows and buttons as the pane, live by Server-Sent Events; sign-in by passkey (Face ID); Web Push. Bun only, no framework. | A long-running server behind an HTTPS proxy, for example a systemd user service. Tommos runs it at https://meander.tommos.ai |
| `pane/` | The pane «План Tommos» beside the chat of a Claude Code session (a mod). Its constants at the top are placeholders: set them for your machine. | Loaded by Claude Code as a mod |
| `daemon/` | `plan-live.mjs`: what runs now (GitHub checks and reviews, deploys, the builders' activity), printed as JSON. `the-cores.mjs`: the CPU guard; it writes `cores.json` and pauses the heavy processes of the lowest task (a frozen cgroup) when the CPU is too busy. | `plan-live.mjs` is run by the app every 10 s and by the pane; `the-cores.mjs` runs on its own: `node daemon/the-cores.mjs` |
| `check/` | `the-plan-matches-the-record.js`: prints every place where the plan disagrees with GitHub. `plan-on-merge.js <pr>`: updates the plan when a pull request is merged and deployed. | Run by the lead session: `node check/the-plan-matches-the-record.js` |

## The settings

Every part reads one file: `~/.config/meander/config.json`, or the path in `MEANDER_CONFIG`. Copy
`meander.config.example.json` there and fill it in: the plan's folder, the name of the file of approvals, the owner's name
and the lead session's name (both said in the messages to the lead), the GitHub repository, its local clone, the folder of
the builders' outputs, the alarm file, the time zone, the app's public address and passkey domain, and the command that
sends the owner a text (it reads the text on stdin; for example a Telegram bot's sender).

## Steps proved by the record

A step in `tasks.json` carries at most one condition; `plan-live.mjs` reads the record and marks it done, so no one has to remember.

| step | done when |
|---|---|
| `{"label": "…", "pr": 12, "is": "check"\|"review"\|"open"}` | the check or review passed (or the PR merged) |
| `{"pr": 12, "is": "merged"}` | the PR is merged |
| `{"pr": 12, "is": "live"}` | merged AND its merge commit is an ancestor of the commit `versionUrl` serves (GitHub compare) |
| `{"migration": "20261215090000"}` | a row in `supabase_migrations.schema_migrations` (one read by `sqlRead` for all) |
| `{"mail": {"from": "wintermute", "since": "2026-12-15T10:00:00Z", "to": "lead"}}` | a file in `mailDir/<to>/{new,done}` named for, or starting with, that sender and newer than `since` |
| `{"by": "yuri"}` | only when `"done": true` is set by hand; shown as «…» (waiting), never ▶ |

In a `running` task the first step that is not done is ▶ (unless red ✗ or waiting). A step with no condition and no
`done` gets `unproven: true`. A read that fails says «не прочитано» and never guesses; such a step stands out of the count (the bar says «N/M · K не прочитано»), and the pane's red line names what was not read and why (GitHub's refusal, a PR GitHub does not know, a migration). A step marked `done` by hand with no condition says «отмечен рукой, без доказательства», is not counted as done, and the bar says «· K рукой»; `check/the-plan-matches-the-record.js` names each. A `pr` (in `prs`, a step, or joined) is checked first: `12`, `"#12"`, `"repo#12"` or `"owner/repo#12"` of this repo is read; a PR of another repo or a word is its own line, never put in a query. Only the PRs of tasks not done are read, in reads of at most 20; a merged PR is read once and kept (`stateDir/merged-prs.json`), and `steps-refresh.mjs` takes its merge commit from there. The transcripts of builders are read in every session folder of the repo (the lead's, `front/`'s, the worktrees'). A step the record proved stays
done (`stateDir/proven.json`). Reads are kept 20 s (`stateDir/cache.json`).

## The record reopens, the line is computed

- A `done` task with `doneAt` is reopened by the daemon (status `running`, `doneAt` cleared, the note starts «открыта снова: сборщик HH:MM» or «открыта снова: PR #N») when a builder transcript naming it (`task: <id>`) began after `doneAt` (or went on writing 3 min past it), or a PR with the line `Task: <id>` was opened after `doneAt`. It is done again only when every step is proven, no PR of it is open and no builder works it. Candidates: approved tasks, `doneAt` younger than 72 h.
- A builder whose transcript ends with an assistant `end_turn` is no builder at once.
- The line of a task is computed: the first unproven step; else a builder seen, the gates of an open PR, the `asks`. A hand-written `left` line (and a `by: front` step) is read only for 2 h after `leftAt` (else `textAt`); older, it stays in the file and is not shown.

## The plan is read from the record (daemon/record.mjs)

Four things are never written by hand; `plan-live.mjs` reads them from GitHub, the transcripts and the steps:

| What | How |
|---|---|
| The PRs of a task | an open PR of the repo whose body has a line `Task: <id>` (or whose title or body names exactly one task id, or whose branch is the last part of a path in a task's `trees`) joins that task; the join is kept in `stateDir/joined.json`. It adds its gates and its deploy as steps (`#N: тесты`, `#N: смысловая проверка`, `#N на бою`) unless a step already names it. |
| «Ждёт» | for a running task, the first unproven step decides: a pr step «Ждёт: гейты по #N (проверка: …, ревью: …)», a migration «Ждёт: миграция <v>», a mail «Ждёт: письмо от …», `by: yuri` «Ждёт: Юрий (…)», `by: front` «Фронт: …». It stands after that step's label and in `line`; a hand-written `left` is never read. |
| A builder works | a Claude Code Agent run whose first prompt line is `task: <id>` and whose transcript (`~/.claude/projects/<repo dir>/*/subagents/*.jsonl`, or a task output) was written in the last 3 minutes: «Сборщик работает с HH:MM». Only the first line and the mtime are read (`agentsDir` in the config overrides the folder). |
| Done | a task whose every step is proven gets `status: "done"` and `doneAt` from the daemon: it is the one writer of that field. |
| The nags | `nag` is false while the task works or its line is «Ждёт: …» or «Сборщик работает»; the push «Стоит 4 ч» reads it. |

## The app

Needs [Bun](https://bun.com) 1.3 or later, `node` (for `plan-live.mjs`), and the GitHub CLI `gh`, signed in.

```bash
cd app
bun install
bun test          # the writes of the file of approvals, the push rule, the session gate
bun src/main.ts   # serves on 127.0.0.1:9350; put an HTTPS proxy in front of it at the config's origin
```

`PORT`, `PLAN_DIR`, `ORIGIN`, `RP_ID` and `STATE_DIR` override the config for one run (a local look on
`http://localhost`, for example).

What it does:
- reads `tasks.json` and the file of approvals every 2 s, `cores.json` every 2 s, and runs `plan-live.mjs` every 10 s:
  one runner on the server, never one per phone;
- a press writes the file of approvals as the pane does: the four lists change, every other field stays, with the moment
  of the write;
- a press that speaks to the lead appends one line to `presses.jsonl`, in the pane's own words: «Задать вопрос», «Всё равно
  непонятно», and the order message that follows a press (15 s after the last press, 3 s after «Hold» or «Запуск»; it lists the order, then the held tasks after «Hold:»). The
  pane reads that file and passes each line to the lead;
- pushes the phone only when a task becomes «Готово, проверяй», when a task's tests go red, when its pull request has a
  conflict with main, or when a task in turn does nothing for 4 hours; at most one push in 10 minutes (what comes inside
  the bound goes in the next push).

Sign-in is a passkey (Face ID on an iPhone). The first passkey, or one for a new phone, is made only through a one-time
link (15 minutes, one use) that this command sends to the owner by the courier of the config:

```bash
cd app && bun bin/first-sign-in.ts
```

A passkey belongs to one domain: when the app moves to a new address, set `origin` and `rpId` to it and make a new passkey by the command above. The session cookie is HttpOnly, Secure and SameSite=Strict, for 30 days. Every route but the sign-in page and the files it
loads (its script and style, the manifest, the service worker, the icons) needs the session. A write from another origin
is refused.

The app's secrets stay in `app/secrets/` (mode 0600, never in git): the VAPID keys of Web Push, made at the first start,
and `state.json` with the passkeys and the hashes of the sessions and the links.

To install it on an iPhone: open the address in Safari, Share, «Add to Home Screen», then open it from the home screen and
press «Включить уведомления» to get the pushes.

## The plan hook

`check/the-plan-is-written-true.py` is a Claude Code PreToolUse hook. It refuses a write of `inbox/plan/tasks.json` that adds a step with «runs» by hand, or a task that waits for the owner with an empty «asks». Register it once in `~/.claude/settings.json`, under `hooks.PreToolUse`:

```json
{
  "matcher": "Write|Edit",
  "hooks": [
    { "type": "command", "command": "/home/claude/projects/meander/check/the-plan-is-written-true.py", "timeout": 10 }
  ]
}
```

Its test: `cd app && bun test`.

## The turn of the order

One rule says which tasks of the owner's order may work now: `daemon/the-turn.mjs`. The CPU guard imports it (copy it beside
`the-cores.mjs` wherever that one runs), and the hook of Agent runs it. Nothing else holds an order of its own.

- The order is the file of approvals' `approved`, minus `paused`, minus the tasks that are done.
- A task **passes the turn on** when it waits for the owner (status `blocked`, or its first open step is `"by": "yuri"`), or
  when the lead writes that it cannot use more cores now: `"full": {"why": "<the serial step or outside wait that holds it>",
  "at": "<ISO>"}` in `tasks.json`. A `full` is read for 30 minutes from `at`, and only with a `why` of 20 characters or more.
- **The turn** is the order up to and including the first task that does not pass the turn on. There is no fixed width.
- The CPU guard freezes the heavy processes of a task below the turn, and frees them when the turn reaches it (`cores.json`
  `turn`, `first`).
- A builder may start for a task in the turn: for the first task that does not pass the turn on at any load, for a task above
  it only while the 1-minute load is under 70% of the cores. A refusal names the task above that is not full and tells the
  lead to split it into parallel parts or to write its `full`.

## The order hook

`check/a-builder-works-only-the-top-tasks.py` is a PreToolUse hook of `Agent|Task`. A builder's brief names its task in a line
`task: <id>`; a brief with none is refused. Read-only agent types pass. On its own error it refuses (fail-closed). It needs
`node` for the rule. Register it as the plan hook above, with `"matcher": "Agent|Task"` and the command
`python3 /home/claude/projects/meander/check/a-builder-works-only-the-top-tasks.py`. `MEANDER_PLAN`, `MEANDER_LOAD` and
`MEANDER_CORES` override the plan's folder, the load and the cores for one run; `app/test/fixtures/the-turn` is a plan where
the top task works and the lower one is refused.

Its tests: `cd app && bun test`.

## License

No license is granted yet. All rights reserved.
