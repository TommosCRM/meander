#!/usr/bin/env python3
"""Appends one answer from the phone to the store of the owner's own words: keep-his-answer.py <store> < line.json

The store is <store>/<the day, UTC>.jsonl, and the hook keep-yuris-words writes it too. That hook has no function to call and
writes only what a session's window saw, so this file takes the same lock (flock on the day's file) and counts the id by the same
rule, the day and the line's number: both writers make one numbering. A line is never rewritten. An answer that stands there
already, known by its signature, is not written again. Any failure ends with a reason and a code that is not 0.
"""
import fcntl
import json
import os
import sys

line = json.load(sys.stdin)
day, sig = line["at"][:10], line["phone"]["sig"]
with open(os.path.join(sys.argv[1], day + ".jsonl"), "a+", encoding="utf-8") as f:
    fcntl.flock(f, fcntl.LOCK_EX)
    f.seek(0)
    n = 0
    for n, old in enumerate(f, 1):
        if sig in old and (json.loads(old).get("phone") or {}).get("sig") == sig:
            sys.exit(0)
    f.write(json.dumps({"id": f"{day}#{n + 1:04d}", **line}, ensure_ascii=False) + "\n")
