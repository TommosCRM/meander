#!/usr/bin/env python3
"""
A builder works only the top tasks of Yura's order (Yura, 9 Dec 2026 13:59, again 15 Dec 15:14 and 15:22:
«мне нужно чтобы эта инструкция исполнялась всегда и не зависела от твоих припадков потери памяти»).

The rule: «Верхняя задача в списке должна работать и пока она не закончится других не брать, за исключением когда
есть явно свободные ядра — тогда две верхние. Другие можно временно включать только если первая ждёт моего ввода
или ещё чего-то. Первая задача никогда не ждёт вторую».

A PreToolUse hook of Agent (and Task). Every builder's brief names its task in a line «task: <id>» (the id in
inbox/plan/tasks.json). The hook walks Yura's order (inbox/plan/yuri.json «approved», minus «paused», minus done):
  - a task that waits for Yura (status «blocked», or its first step not done is «by: yuri») passes the turn on;
  - the first task that does not wait is the top: it may have builders;
  - the next such task may have builders only while the cores are clearly free (load of 1 min < half the cores);
  - any other task gets no builder. A brief with no «task:» line is refused.
Read-only agents (Explore, Plan, claude-code-guide, reviewer, statusline-setup) pass. On its own error the hook refuses
and says why (fail-closed): a builder that skips the order is what Yura forbade.
"""
import json, os, re, sys

PLAN = os.environ.get("MEANDER_PLAN", "/home/claude/projects/the-crm/inbox/plan")
READ_ONLY = {"Explore", "Plan", "claude-code-guide", "reviewer", "statusline-setup"}


def deny(why):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                             "permissionDecisionReason": why}}))
    sys.exit(0)


def waits_for_yura(t):
    if t.get("status") == "blocked":
        return True
    for s in t.get("steps") or []:
        if not s.get("done"):
            return s.get("by") == "yuri"
    return False


def the_tasks_that_may_work(order, tasks, paused, load, cores):
    by = {t["id"]: t for t in tasks}
    open_ = [i for i in order if i in by and by[i].get("status") != "done" and i not in paused]
    may, tops = [], 0
    for i in open_:
        if waits_for_yura(by[i]):
            may.append(i)
            continue
        if tops == 0 or (tops == 1 and load < cores / 2):
            may.append(i)
            tops += 1
            continue
        break
    return may, open_


def main():
    try:
        e = json.load(sys.stdin)
        if e.get("tool_name") not in ("Agent", "Task"):
            sys.exit(0)
        ti = e.get("tool_input") or {}
        if ti.get("subagent_type") in READ_ONLY:
            sys.exit(0)
        m = re.search(r"^\s*task:\s*([A-Za-z0-9_-]+)", ti.get("prompt") or "", re.M)
        if not m:
            deny("A builder's brief names its task in a line «task: <id>» (the id in inbox/plan/tasks.json). "
                 "Yura's rule: the top task of his order works; the second only on clearly free cores; "
                 "a lower one only while those above wait for him.")
        task = m.group(1)
        y = json.load(open(os.path.join(PLAN, "yuri.json")))
        tj = json.load(open(os.path.join(PLAN, "tasks.json")))
        tasks = tj["tasks"] if isinstance(tj, dict) else tj
        load = float(os.environ.get("MEANDER_LOAD") or os.getloadavg()[0])
        cores = int(os.environ.get("MEANDER_CORES") or os.cpu_count() or 1)
        may, open_ = the_tasks_that_may_work(y.get("approved") or [], tasks, set(y.get("paused") or []), load, cores)
        if task in may:
            sys.exit(0)
        if task not in (y.get("approved") or []):
            deny(f"Task «{task}» is not in Yura's order (yuri.json «approved»). An urgent task goes into the order first "
                 f"(at its place); then a builder.")
        deny(f"Task «{task}» is not at the top of Yura's order. Builders may work now only: {', '.join(may) or 'none'} "
             f"(load {load:.1f} on {cores} cores). Finish the top task first, or let it wait for Yura. "
             f"Yura, 9 Dec 13:59: «Верхняя задача в списке должна работать и пока она не закончится других не брать».")
    except SystemExit:
        raise
    except Exception as x:  # fail-closed
        deny(f"The hook of Yura's order could not read the plan ({type(x).__name__}: {x}); no builder starts until it can.")


if __name__ == "__main__":
    main()
