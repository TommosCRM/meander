#!/usr/bin/env python3
"""
A builder works only in the turn of Yura's order (Yura, 9 Dec 2026 13:59; 15 Dec 15:14 and 15:22; 16 Dec 13:25, 18:08 and 18:24:
«ты должен форсировать распараллеливание задач вверху. Первые две (даже одна) - это правильный выбор если параллеливание
работает и дает прирост. А если нет, то ниже.»).

A PreToolUse hook of Agent (and Task) and SendMessage. Every builder's brief names its task in a line «task: <id>» (the id in
inbox/plan/tasks.json). The rule itself is daemon/the-turn.mjs, the one the CPU guard reads too; this hook reads the plan and
the load and asks it:
  - the order is yuri.json «approved», minus «paused», minus done;
  - a task passes the turn on when it waits for Yura (status «blocked», or its first open step is «by: yuri»), or when the
    record holds it busy (daemon/busy.mjs: a live builder, a PR in check, a deploy in progress, an armed merge job, a nightly
    date or a mail not come, a peer named by «full» whose mail from the lead has no answer). A hand mark alone passes nothing
    on (17 Dec 18:11). The rule reads the record plan-live writes (stateDir/busy.json); a record older than 45 s is renewed
    once by plan-live, and a count it still cannot read refuses with its reason;
  - a builder is allowed for the first task that does not pass the turn on, and for a task above it while Meander's governor
    reads no pressure (busy3 under 80%, PSI, the RAM floor); the 1-minute load, under 70% of the cores, is read only when the
    governor does not answer; a task below it gets none. No fixed limit of two.
After the turn comes the limit (24 Dec 2026, 16:38): at most three tasks are in work. daemon/places.mjs holds it; a builder of a fourth
task is refused until one of the three is proved on his screen (bin/meander-place).
A message (SendMessage) to a builder wakes it, so it goes by the same rule and names its task the same way (24 Dec 2026, 06:16:
eight builders of lower tasks were woken past the hook); one that begins «stop: <id>» passes, and so does one to a builder that the record of busy holds at work on that task, or to another session.
A brief with no «task:» line is refused. Read-only agents (Explore, Plan, claude-code-guide, reviewer, statusline-setup) pass.
On its own error the hook refuses and says why (fail-closed): a builder that skips the order is what Yura forbade.
"""
import json, os, re, shutil, subprocess, sys, urllib.request
from datetime import datetime, timezone

PLAN = os.environ.get("MEANDER_PLAN", "/home/claude/projects/the-crm/inbox/plan")
BUILDER = re.compile(r"^a[0-9a-f]{16}$")  # the id of a builder that this session started
STOP = re.compile(r"\s*stop:\s*[A-Za-z0-9_-]+")
READ_ONLY = {"Explore", "Plan", "claude-code-guide", "reviewer", "statusline-setup"}
PLACE = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "bin", "meander-place")
RULE = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "daemon", "the-turn.mjs")
MEANDER_URL = os.environ.get("MEANDER_URL", "http://127.0.0.1:9350").rstrip("/")
TOKEN_CANDIDATES = (
    os.environ.get("MEANDER_TOKEN_FILE", ""),
    "/home/claude/projects/meander/app/secrets/agent.token",
    os.path.expanduser("~/.local/state/meander/agent.token"),
)


def read_governor_hetzner():
    """Read live Hetzner metrics from Meander v2 Governor; empty dict if unreachable."""
    tok = ""
    for path in TOKEN_CANDIDATES:
        if path and os.path.isfile(path):
            try:
                tok = open(path, encoding="utf-8").read().strip()
                if tok:
                    break
            except OSError:
                pass
    if not tok:
        return {}
    try:
        req = urllib.request.Request(
            f"{MEANDER_URL}/api/metrics",
            headers={"Accept": "application/json", "Authorization": f"Bearer {tok}"},
        )
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        h = next((x for x in (data.get("hosts") or []) if x.get("host") == "hetzner" and x.get("ok")), None)
        if not h:
            return {}
        return {
            "busy3": h.get("cpu_avg3_pct"),
            "ramAvailMb": h.get("ram_avail_mb"),
            "pressure": h.get("pressure"),
        }
    except Exception:
        return {}


def deny(why):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                             "permissionDecisionReason": why}}))
    sys.exit(0)


def works_already(builder, task):
    """The record of busy (daemon/busy.mjs), not older than two minutes, holds this builder at work on this task."""
    path = os.environ.get("MEANDER_BUSY") or os.path.expanduser("~/.local/state/meander/busy.json")
    try:
        r = json.load(open(path, encoding="utf-8"))
        at = datetime.fromisoformat(r["at"].replace("Z", "+00:00"))
        if abs((datetime.now(timezone.utc) - at).total_seconds()) > 120:
            return False
        return any(x.get("kind") == "builder" and builder[:8] in x.get("text", "") for x in r["tasks"].get(task) or [])
    except Exception:  # an unread record proves nothing: the rule decides
        return False


def main():
    try:
        e = json.load(sys.stdin)
        tool, ti = e.get("tool_name"), e.get("tool_input") or {}
        if tool == "SendMessage":
            words = ti.get("message") if isinstance(ti.get("message"), str) else ""
            if not BUILDER.match(str(ti.get("to") or "")) or STOP.match(words):
                sys.exit(0)
        elif tool in ("Agent", "Task"):
            if ti.get("subagent_type") in READ_ONLY:
                sys.exit(0)
            words = ti.get("prompt") or ""
        else:
            sys.exit(0)
        m = re.search(r"^\s*task:\s*([A-Za-z0-9_-]+)", words, re.M)
        if not m and tool == "SendMessage":
            deny("A message to a builder begins with «task: <id>» (the id in inbox/plan/tasks.json), for it wakes the builder; "
                 "one that stops it begins with «stop: <id>».")
        if not m:
            deny("A builder's brief names its task in a line «task: <id>» (the id in inbox/plan/tasks.json). "
                 "Yura's rule: the top task of his order gets the builders; a lower one only when every task above it "
                 "waits for him or is full.")
        if tool == "SendMessage" and works_already(ti["to"], m.group(1)):
            sys.exit(0)
        y = json.load(open(os.path.join(PLAN, "yuri.json")))
        tj = json.load(open(os.path.join(PLAN, "tasks.json")))
        plan = {
            "task": m.group(1),
            "approved": y.get("approved") or [],
            "paused": y.get("paused") or [],
            "tasks": tj["tasks"] if isinstance(tj, dict) else tj,
            "load": float(os.environ.get("MEANDER_LOAD") or os.getloadavg()[0]),
            "cores": int(os.environ.get("MEANDER_CORES") or os.cpu_count() or 1),
        }
        # Use Meander v2 Governor metrics when live (skip when tests pin MEANDER_LOAD or disable refresh).
        if not os.environ.get("MEANDER_LOAD") and os.environ.get("MEANDER_REFRESH") != "false":
            plan.update(read_governor_hetzner())
        node = shutil.which("node") or "/usr/bin/node"
        done = subprocess.run([node, RULE], input=json.dumps(plan), capture_output=True, text=True, timeout=20)
        if done.returncode != 0:
            raise RuntimeError(f"the rule {RULE} exited {done.returncode}: {done.stderr.strip()[:300]}")
        verdict = json.loads(done.stdout)
        if verdict.get("ok") is True:
            got = subprocess.run([node, PLACE, "--take", m.group(1), "--who", "a builder of the lead"], capture_output=True, text=True,
                                 timeout=20, env={**os.environ, "MEANDER_PLAN": PLAN})
            if got.returncode != 0:
                deny(got.stderr.strip()[:1500] or "The places of work could not be read; no builder starts until they are.")
            sys.exit(0)
        deny(verdict.get("why") or "The rule of the turn refused, with no reason.")
    except SystemExit:
        raise
    except Exception as x:  # fail-closed
        deny(f"The hook of Yura's order could not read the plan or its rule ({type(x).__name__}: {x}); no builder starts until it can.")


if __name__ == "__main__":
    main()
