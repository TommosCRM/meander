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
| the file of approvals (`approvalsFile` in the config) | the owner's presses; `paused` also the daemon's Hold (below) | `approved` (in order), `paused`, `started`, `checked` |
| `cores.json` | the CPU guard (`governorLoop` of `app/src/main.ts`; `daemon/the-cores.mjs` is the old one and does not run) | how busy the CPU is, and which task it paused |
| `presses.jsonl` | the app | one line `{at, text}` for each press that speaks to the lead |
| `questions.json` | a question: `bin/meander-ask`; its answer: the app | the lead's questions for the owner, with their answers (below) |
| `places.json` | the hook of builders, `bin/meander-place` | who holds the three places of work, and the proof that freed each (below) |

None of these files is in this repository.

## The parts

| Folder | What it is | How it runs |
|---|---|---|
| `app/` | The phone app (a PWA): the same sections, rows and buttons as the pane, live by Server-Sent Events; sign-in by passkey (Face ID); Web Push. Bun only, no framework. | A long-running server behind an HTTPS proxy, for example a systemd user service. Tommos runs it at https://meander.tommos.ai |
| `pane/` | The pane «План Tommos» beside the chat of a Claude Code session (a mod). Its constants at the top are placeholders: set them for your machine. | Loaded by Claude Code as a mod |
| `the-question-on-the-phone/` | A question of the lead at the desk and on the phone at once (a mod; see «A question on the phone»). | `claude --plugin-dir`; its test: `claude plugin test the-question-on-the-phone` |
| `daemon/` | `plan-live.mjs`: what runs now (GitHub checks and reviews, deploys, the builders' activity), printed as JSON; it also writes `stateDir/where.json` (the PRs, the open PRs' branches and the worktrees of the live builders' briefs, by task). `the-cores.mjs`: the CPU guard; it writes `cores.json` and pauses the heavy processes of the lowest task (a frozen cgroup) when the CPU is too busy; whose a process is and what is paused first is `the-pause.mjs`. | `plan-live.mjs` is run by the app every 10 s and by the pane; `the-cores.mjs` runs on its own: `node daemon/the-cores.mjs` |
| `check/` | `the-plan-matches-the-record.js`: prints every place where the plan disagrees with the record. `plan-on-merge.js <pr>`: writes «#N на бою» when a pull request is merged and deployed (never «done»). `the-meander-rules.mjs`: the rules of Meander from the lead's memory, at most 40 lines, for the lead's SessionStart(compact) hook. | Run by the lead session: `node check/the-plan-matches-the-record.js` |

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
| `{"label": "…", "pr": 12, "is": "check"\|"review"\|"open"}` | the tests (CI v2's verdict) or the review (`review` and `semantic-review` both) passed (or the PR merged) |
| `{"pr": 12, "is": "merged"}` | the PR is merged |
| `{"pr": 12, "is": "live"}` | merged AND its merge commit is an ancestor of the commit `versionUrl` serves (GitHub compare) |
| `{"migration": "20261215090000"}` | a row in `supabase_migrations.schema_migrations` (one read by `sqlRead` for all) |
| `{"mail": {"from": "wintermute", "since": "2026-12-15T10:00:00Z", "to": "lead"}}` | a file in `mailDir/<to>/{new,done}` named for, or starting with, that sender and newer than `since` |
| `{"nightly": "2026-12-18"}` | the run of the nightly workflow (`nightlyWorkflow`, default `nightly.yml`) of that date in the config's time zone concluded «success»; a failed one is red, one not run yet waits («Ждёт: ночной прогон …») |
| `{"by": "yuri"}` | only when `"done": true` is set by hand; shown as «…» (waiting), never ▶ |
| `{"by": "builder"\|"front"\|"<peer>"}` | a worker's step. It runs while its worker is seen: a builder of any session (`by: builder`), a builder of the front's session or a write in the task's `dirs` (`by: front`), an open PR of the task (a peer session, `by: toyto`). With none it waits with its reason («Никто не работает: …»), never «?». Done when the worker stopped and a PR of the task has a commit after the worker began (a peer: every PR it worked is merged). |

`{"by": "lead"}` and a step with no condition are «unproven» («?»): the lead writes no such step.

In a `running` task the first step that is not done is ▶ (unless red ✗ or waiting). A step with no condition and no
`done` gets `unproven: true`. A read that fails says «не прочитано» and never guesses; such a step stands out of the count (the bar says «N/M · K не прочитано»), and the pane's red line names what was not read and why (GitHub's refusal, a PR GitHub does not know, a migration). A step marked `done` by hand with no condition says «отмечен рукой, без доказательства», is not counted as done, and the bar says «· K рукой»; `check/the-plan-matches-the-record.js` names each. A `pr` (in `prs`, a step, or joined) is checked first: `12`, `"#12"`, `"repo#12"` or `"owner/repo#12"` of this repo is read; a PR of another repo or a word is its own line, never put in a query. Only the PRs of tasks not done are read, in reads of at most 20; a merged PR is read once and kept (`stateDir/merged-prs.json`), and `steps-refresh.mjs` takes its merge commit from there. The transcripts of builders are read in every session folder of the repo (the lead's, `front/`'s, the worktrees'). A step the record proved stays
done (`stateDir/proven.json`). Reads are kept 20 s (`stateDir/cache.json`).

## The record reopens, the line is computed

- A `done` task with `doneAt` is reopened by the daemon (status `running`, `doneAt` cleared, the note starts «открыта снова: сборщик HH:MM» or «открыта снова: PR #N») when a builder transcript naming it (`task: <id>`) began after `doneAt` (or went on writing 3 min past it), or a PR with the line `Task: <id>` was opened after `doneAt`. It is done again only when every step is proven, no PR of it is open and no builder works it. Candidates: approved tasks, `doneAt` younger than 72 h.
- A builder whose transcript's last spoken line is an assistant `end_turn` is no builder at once; one silent up to 30 minutes while its last spoken line is a tool call or a tool's answer is still a builder (its tests run).
- The daemon closes only a task that is `running`, not on Hold, with every step proven, no builder, no write seen in its folders, no gate run, no open PR and no open ask. Nothing else writes `done` (`check/plan-on-merge.js` writes only «#N на бою»).
- A run of a task begins when the daemon first sees it `running` (`stateDir/runs.json`) and ends when it is done: a PR joined to it that merged before its run began proves nothing in it and is not shown; a task that never ran has no run.
- A task that does not work now (on Hold, `blocked`, `new`) is not judged: a step marked done by hand is drawn done, with no «рукой»; on a running task it stays a claim.
- An ask that begins with the name of another (Тойто or Toyto, Фронт, Wintermute, ревьюер, лид, сборщик) waits for that one; every other ask is the owner's (`isHisAsk` of `daemon/asks.mjs`). «Задать вопрос» stands on the phone and in the pane only when an open question of the task is in `questions.json`, an ask is the owner's, or a line of `left` begins «Ждёт: Юра …» (`hisWaitOf`; his words of 9 Dec 2026, and the order to the lead names the words after his name); a blocked task with none of these says whom it waits for, with no button (23 Dec 2026: a press at «Тойто: …» ordered the lead to open a question that did not exist).
- The line of a task is computed: the first unproven step; else a builder seen, the gates of an open PR, the `asks`. A hand-written `left` line (and a `by: front` step) is read only for 2 h after `leftAt` (else `textAt`); older, it stays in the file and is not shown.

## The plan is read from the record (daemon/record.mjs)

Four things are never written by hand; `plan-live.mjs` reads them from GitHub, the transcripts and the steps:

| What | How |
|---|---|
| The PRs of a task | an open PR of the repo whose body has a line `Task: <id>` (or whose title or body names exactly one task id, or whose branch is the last part of a path in a task's `trees`) joins that task; the join is kept in `stateDir/joined.json`. It adds its gates and its deploy as steps (`#N: тесты`, `#N: смысловая проверка`, `#N на бою`) unless a step already names it. |
| «Ждёт» | for a running task, the first unproven step decides: a pr step from its gates: «Идут тесты #N: прошли 2 из 3», «Идёт ревью #N», «Ждёт: починка #N» (a shard, the verdict or either review refused), «Ждёт: слияние #N», else «Ждёт: гейты по #N (проверка: …, ревью: …)» (`busy.mjs` gatesOf reads them for every reader: the tests are CI v2 alone; the old gates' run `check` holds no merge and is not read), a migration «Ждёт: миграция <v>», a mail «Ждёт: письмо от …», `by: yuri` «Ждёт: Юрий (…)», `by: front` «Фронт: …». A worker's step with nobody at it waits for the gates while an open PR of the task is in check (a shard of CI v2, its verdict, `review` or `semantic-review` waits or runs) or in the merge queue; «Никто не работает» stands only with none. It stands after that step's label and in `line`; a hand-written `left` is never read. |
| A builder works | a Claude Code Agent run whose brief, or the last message of its own session, has a line `task: <id>` (23 Dec 2026: a builder resumed for another task was counted under its first one; it works the new one since the hour of the first message about it; a file, a tool's result and a letter of another agent never count) and whose transcript (`~/.claude/projects/<repo dir>/*/subagents/*.jsonl`, or a task output) was written in the last 3 minutes, or up to 30 while a tool call of it runs: «Сборщик работает с HH:MM»; a transcript in the front's folder (`…-front`) is the front's builder: «Фронт работает с HH:MM». The first line, the last 8 KB, the mtime and the bytes written since the last look are read (`stateDir/said.json` keeps where it stopped; `agentsDir` in the config overrides the folder). |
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
- the button of a task with an open question is «Ответить на вопрос»: the press brings that question up and orders nothing.
  Without one it is «Задать вопрос»: the lead gets one order in three minutes, to put the question with `bin/meander-ask`, and
  the phone says at the place of the questions «Лид пишет вопрос. Он появится здесь.», after three minutes «Вопрос ещё не готов:
  лид занят.» with the hour of the press. The question that comes opens there by itself, and its push comes to a closed app.
  The wait is kept over a restart; it ends with the question, when the task asks him nothing more, and after a day;
- a press that speaks to the lead appends one line to `presses.jsonl`: «Задать вопрос», «Всё равно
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

## A question on the phone

The lead asks the owner on the phone as Claude Code's AskUserQuestion window does at the desk. The lead writes the question:

```bash
bin/meander-ask < question.json     # prints the id, or refuses with the reason
bin/meander-ask --take <id>         # the answer, after its signature is checked; marks it as taken
bin/meander-ask --withdraw <id>     # takes back a question with no answer
bin/meander-ask --list              # what waits for an answer, and the answers not taken
```

`question.json` is one object: `task` (an id of `tasks.json`), `header`, `question` (one, in Russian), `situation` (two or three
short facts), `options` (two to four, each `{label, description}`; the description says what the answer changes; the first label
ends with «(рекомендую)»), and, when they are there, `before` («Ты решал раньше», needed when a clause such as LEGAL-03.2 is
named), `was` and `now` (a requirement whole, both or none). The rules are in `daemon/questions.mjs`.

- The question stands above everything in the app, one at a time. A tap chooses, «Ответить» sends. The first answer stands; a
  second one is refused and told so. His last answers stand under «Отвечено» for 24 hours.
- One push for one question, at once, outside the bound of 10 minutes, never repeated.
- The answer goes to the lead as a line of `presses.jsonl`. The pane drops a line written while no session listened, so an
  answer nobody took (`--take`) is said again every 10 minutes.
- **The window at the desk and the phone at once** (`the-question-on-the-phone/`, a mod): start the lead's session with `claude --plugin-dir /home/claude/projects/meander/the-question-on-the-phone` and name the task in the call, `metadata: {source: "task: <id>"}`. The question of AskUserQuestion then stands on the phone too, in its own words; the first answer wins and the other place closes. With no task named, or with two questions, a multiple choice or a preview, it stays at the desk alone. The window's own hooks judge it first: one they refuse, also under autonomy, never reaches the phone. The answer goes back into the call, so there is no `--take`.
- Each signed answer, of both ways, leaves one line in the store of the owner's own words, `<wordsDir>/<day, UTC>.jsonl` (`wordsDir` in the config; no path, no line; the folder must stand). The line has the shape of a pick at the desk with `kind: "phone"`, and `phone` in it is the signed record of `questions.json`: `isHis(line.phone, <answers.pub>)` of `daemon/questions.mjs` proves the line alone. The signature also covers `project`, the config's `repo`: whose plan asked, for a reader of a store that holds the words of several projects. `daemon/keep-his-answer.py` writes it under the lock and by the numbering of the hook `keep-yuris-words`. When it cannot be written, the answer still counts and the app's log says «[words] not kept»; it is not tried again. An app started with `PLAN_DIR` (a look, a trial) keeps no line.
- An answer is the owner's word. `POST /api/answer` takes only his browser's session, never the machine's token. The app signs
  each answer with `secrets/answers.key` over the question and the answer; an answer with no true signature counts as none: the
  question still waits, the app says so, and `--take` refuses it. **Act on an answer only after `--take`.** A program that runs as
  the same user can read that key: the signature stops a mistake and a plain write into the file, not a program that means to forge.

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
  when the record holds it **busy** (`daemon/busy.mjs`; never written by hand). Busy is a serial step of the task in work:
  - a live builder of the task (its transcript, as «A builder works» above; a builder whose session recorded it stopped — a
    `completed`, `killed` or `failed` notification of its task-id in `<session>.jsonl` — is no builder from that moment);
  - an open PR of the task whose gates (its tests, its reviews) are queued or running;
  - an open PR of the task in GitHub's merge queue, in any state (queued, awaiting checks, mergeable): it waits for the queue,
    not for a person; the reason names its place («PR #N in the merge queue (position P, queued)»);
  - a deploy run of its merged PR that has not completed;
  - a merge job armed for its PR (a process whose command is a merge or arm script and names the PR);
  - the step in hand waits for a nightly run of a date or for a mail that has not come;
  - a wait for a peer session, the one case the hand field `full` is read: `"full": {"why": "<20+ characters>", "peer": "toyto"}`
    counts only while the record shows the lead's mail to that peer (`mailDir/<peer>/{new,work,done}`, from `leadMailbox`,
    default `tommos-dev`, in the last 24 hours) with no mail of the peer to the lead after it. A `full` with no such mail —
    «waits for the front's free place», «one builder in one branch» — passes nothing on (17 Dec 18:11).
  It stops being busy the minute none of these holds. `plan-live.mjs` counts it and writes `stateDir/busy.json`
  (`{at, tasks: {id: [{kind, text}]}, unread: {id: why}}`) and the field `busy` of its answer.
- The hook reads `busy.json` (or `MEANDER_BUSY`); one older than 45 s is renewed once by `MEANDER_REFRESH` (default:
  `node daemon/plan-live.mjs`); a count it still cannot read refuses with its reason (fail-closed). The CPU guard calls the
  same `theTurn` with no count: it reads `busy.json` up to 2 minutes old, older counts nobody busy.
- **The turn** is the order up to and including the first task that does not pass the turn on. There is no fixed width.
- The CPU guard freezes the heavy processes of a task below the turn, and frees them when the turn reaches it (`cores.json`
  `turn`, `first`).
- When the cores are more than 80% busy for three minutes it pauses the lowest first: the processes of no task, then the lowest
  task of the order up; task one never (Yura, 16 Dec 13:25). A process is a task's by its folder or its parents' (the task's
  `trees`/`dirs`, a worktree a live builder's brief names, an open PR's branch, a folder `wt-<id>`), or by a PR a script
  of its chain is run for (`merge-with-the-lock.sh 3750`), or by a commit its folders name that one worktree stands on
  (`…/review-<commit>/review`, a reader whose parents are gone). What the text of a command names says nothing (23 Dec 2026: the
  reviewer's `peer-ask` named a builder's worktree and stood frozen with it for two hours). A bare name in `trees` or `dirs` is that
  folder beside the repository. `cores.json` names each process of no task: its command and folder.
- A task of the order stands at its place whatever its `status` word is, but `done` (22 Dec 2026: the chat was still `new`, and its
  review stood frozen 18 minutes as «no task»). The first `running` task and each one above it are never frozen.
- A process frozen as «no task» goes to its task when the task is known: thawed when that task runs, frozen with it when it stands.
- A process that holds a lock the whole box waits on is never frozen, nor is its task: the full gate's, the review's mirror, and
  the turn of the walks of the screens (`the-walk-of-the-screens.lock`). A child `flock` of the walk holds that turn, so the guard
  looks for the `flock` and spares the walk that started it, what the walk started (its browser) and what it runs under (23 Dec
  2026: a frozen walk kept the turn, and every other walk waited 20 minutes and failed).
- An `oracle-run` that sends its work to Oracle takes almost no core here: the wrapper, what it started (ssh, rsync), the shell that
  only waits for it and the reader of its output (`| tail`) are never frozen and are not counted for their task. One that stands in a
  pause goes to the group `tommos-oracle-run` at the guard's next look. A wrapper that fell back to this box is heavy, and the
  pause holds it; the log says when one that was freed goes back (23 Dec 2026: a paused task's wrapper stood frozen for 16 minutes and
  kept one of the three slots; Oracle had refused it before the freeze, so freed, it fell back at once).
- The Meta stand's runner (`tommos-the-stands-runner-pass` / `the-stands-own-runner`, all it started including its vitest tool call,
  the shell that only waits for it and the reader of its output) is never frozen and is not counted as heavy work; one that stands
  in a pause goes to the group `tommos-stand-runner` at the guard's next look (TOM-29).
- A review before a push (`scripts/review-before-push`, all it runs, the shell that only waits for it) of a task in the turn is never
  frozen; one that stands in a pause goes to the group `tommos-review`. Its task is the one of its worktree, or of the worktree that stands
  on the commit it reads: a worktree no task names has none. A review with no task is held only while the CPU is over its limit
  (busy3 80%, or the pressure); other processes of no task are held from 75% (23 Dec 2026, 17:50 and 18:00: two reviews stood frozen).
- A move of a process that failed stands in the log of `cores.json` with its reason, once.
- The thaw goes by the order, highest first, 10 seconds apart while the last 10 seconds show free cores (under 55%). Against
  flapping: a thaw comes at least 60 seconds after a freeze, and a thawed task is not frozen again for 5 minutes.
- The first stopped task of the order comes back also under 70% (busy3 and busy1) while no other task below task one takes half a core,
  one at a time; not with the PSI of the CPU from 30, nor short of RAM, nor for the processes of no task (23 Dec 2026, 23:20: about 70%
  of the box was work no pause holds, busy3 never fell under 55%, and nine tasks stood while only task one worked). A box that is nearly
  full gives that task about 5 minutes of work, then 3 of pause.
- The CPU of a task is what its processes, the ended ones too, used in the last minute (`/proc/<pid>/stat` between the
  looks), not `ps pcpu`, the average of their whole life: that one read 21% for a group that took 275% (24 Dec 2026).
- A builder may start for a task in the turn: for the first task that does not pass the turn on at any load, for a task above
  it only while the governor reads no pressure: busy3 (in at 80%, out under 55%), PSI of the CPU (in at 30, out under 15), 10 GiB
  of free RAM. The 1-minute load decides nothing (Yura, 19 Dec 2026): it is a number in a text, and the hook's fallback (under 70%
  of the cores) when the governor does not answer. A refusal names what it counted for each task above
  (««a» (1): busy: builder a1b2c3d4… since 17:04; «b» (2): not busy: nobody works, no PR in check, …») and tells the lead to
  split the task that stops the turn into parallel parts.
- The plan check counts the turn the same way (`theTurn` over plan-live's `busy`) and says «OUT OF TURN» only for a task
  whose live builder the record shows.

## Hold by itself (daemon/hold.mjs)

- A step may wait for something outside us: `{"label": "Meta одобрила приложение", "waits": "outside"}`. It is done only by a
  hand `"done": true` (as `by: yuri`), or by its own condition when it has one (a mail, say).
- `plan-live.mjs` moves a `running` task into `paused` of the file of approvals when every open step of it waits outside — a
  nightly run of a date not run yet, or a `waits: outside` step — and no work holds it busy (a builder, its gates, a deploy, a
  merge job). It takes the task out when that thing arrives (the nightly ran, the step is proven or its mark is cleared), and a
  red nightly or a new step of work takes it out too. A read that fails moves nothing.
- Only a task it put there itself: `stateDir/held.json` keeps who paused it (`{id: {at, why}}`). A task the owner paused by his
  own press is never taken out by the program. A task he started from the program's Hold («Запуск») is not held again for
  the same wait.
- Only `paused` changes in the file of approvals; `approved` (the order) and every other field stay as they were.
- Each move writes one line first in the task's `note` («в Hold: ждёт ночной прогон 2026-12-18», «из Hold: …») and one line
  in the plan's log, `planDir/plan.log` (`<ISO> <id>: <line>`); the answer of `plan-live.mjs` carries them as `hold`.


## The order hook

`check/a-builder-works-only-the-top-tasks.py` is a PreToolUse hook of `Agent|Task|SendMessage`. A message to a builder wakes it, so it goes by the same rule («stop: <id>» passes). A builder's brief names its task in a line
`task: <id>`; a brief with none is refused. Read-only agent types pass. On its own error it refuses (fail-closed). It needs
`node` for the rule. Register it as the plan hook above, with `"matcher": "Agent|Task|SendMessage"` and the command
`python3 /home/claude/projects/meander/check/a-builder-works-only-the-top-tasks.py`. `MEANDER_PLAN`, `MEANDER_LOAD` and
`MEANDER_CORES` override the plan's folder, the load and the cores for one run; `app/test/fixtures/the-turn` is a plan where
the top task works and the lower one is refused.

At most three tasks are in work (24 Dec 2026). After the turn the same hook asks `daemon/places.mjs`: a builder of a fourth task is
refused, with the names of the three. `bin/meander-place` shows them. A place is freed by a proof (who looked, where, what was seen,
the picture or the log; never by its builder) or by the id of the owner's own words. A task that waits holds no place while its question
is open in `questions.json`, or until the day named with a person. A critical defect of production pushes out the lowest of the three.
A peer session starts no builder through the hook: the lead writes its place with `--take <task> --who <session>`.

Its tests: `cd app && bun test`.

## License

No license is granted yet. All rights reserved.
