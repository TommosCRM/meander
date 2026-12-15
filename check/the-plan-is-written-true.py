#!/usr/bin/env python3
"""The plan of Meander is written true (Yuri, 2026-12-15, the lead-dispatcher pilot: «tasks.json refuses "runs" by hand
and "waits for Yuri" with no asks»).

PreToolUse on Write and Edit (a REPL's write() and edit() reach the same hook), for the file inbox/plan/tasks.json:
  * a step that carries «runs» is refused: the plan's reader works out «runs» from the record (inbox/plan/steps.mjs),
    never from a hand;
  * a task that is not done, whose «left» or «note» has a «Ждёт:» part that names Yuri («ты», «твой», «Юра»), and whose
    «asks» is empty, is refused: what waits for him is a line of «asks», or the plan does not show it to him.
Only a violation the write ADDS is refused (the file's old ones stay until the lead cleans them). A text that is no
JSON, or any error of this hook, lets the write through and says so on stderr. It reads the text: no network, no run.
"""
import json
import os
import re
import sys

THE_FILE = re.compile(r"(?:^|/)inbox/plan/tasks\.json$")
A_WAIT = re.compile(r"Ждёт:([^\n;]*)")
NAMES_YURI = re.compile(r"(?<!\w)(?:ты|тво[йяеёи]\w*|юр\w*)(?!\w)", re.IGNORECASE)


def the_words(task):
    out = []
    for key in ("left", "note"):
        v = task.get(key)
        out += [str(x) for x in v] if isinstance(v, list) else [str(v)] if v else []
    return out


def the_violations(tasks):
    """A set of «<task id>: <what>» for a parsed plan. Pure."""
    found = set()
    for task in tasks if isinstance(tasks, list) else []:
        if not isinstance(task, dict):
            continue
        tid = task.get("id")
        for step in task.get("steps") or []:
            if isinstance(step, dict) and "runs" in step:
                found.add(f"{tid}: the step «{step.get('label')}» carries «runs» by hand; the reader works it out from the record.")
        if task.get("status") != "done" and not task.get("asks"):
            for words in the_words(task):
                for part in A_WAIT.findall(words):
                    if NAMES_YURI.search(part):
                        found.add(f"{tid}: it waits for Yuri («Ждёт:{part.strip()[:60]}») and its «asks» is empty; "
                                  "put what waits for him into «asks».")
    return found


def the_text_after(tool, tool_input, old_text):
    """The file's text once the tool has written it, or None when it cannot be told. Pure."""
    if tool == "Write":
        return tool_input.get("content")
    if tool == "Edit" and old_text is not None:
        old, new = tool_input.get("old_string"), tool_input.get("new_string")
        if not isinstance(old, str) or not isinstance(new, str) or old not in old_text:
            return None
        return old_text.replace(old, new) if tool_input.get("replace_all") else old_text.replace(old, new, 1)
    return None


def the_refusal(tool, tool_input):
    """The words of a refusal, or None. Reads the file's text before the write."""
    path = tool_input.get("file_path") or ""
    if not THE_FILE.search(path):
        return None
    try:
        old_text = open(path, encoding="utf-8").read() if os.path.exists(path) else None
    except OSError:
        old_text = None
    new_text = the_text_after(tool, tool_input, old_text)
    if new_text is None:
        return None
    try:
        new = the_violations(json.loads(new_text))
        old = the_violations(json.loads(old_text)) if old_text else set()
    except ValueError:
        return None
    added = sorted(new - old)
    if not added:
        return None
    return "The plan of Meander is refused: " + " | ".join(added[:5])


def main():
    try:
        d = json.load(sys.stdin)
        why = the_refusal(d.get("tool_name") or "", d.get("tool_input") or {})
    except Exception as e:  # noqa: BLE001
        print(f"the-plan-is-written-true: {type(e).__name__}: {e}; the write passes unchecked.", file=sys.stderr)
        return 0
    if why:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                                 "permissionDecisionReason": why}}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
