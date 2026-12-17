#!/bin/bash
# A live check of the mod, for after a Claude Code upgrade: what
# `claude plugin test` cannot show is that this build loads the module
# and its hooks reach a real session. Drives one throwaway headless
# session with only this plugin loaded (no user settings, so no other
# hook answers), then reads its transcript:
#   PASS = no denial on the negative controls, a denial on the commit
#          whose subject ends in a period, the comment reminder on the
#          commit that adds comments, and the primers in the system
#          prompt (the model quotes one of their lines back).
# Cost: one short claude-haiku session against your subscription.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
git -C "$WORK" init -q
git -C "$WORK" config user.email verify@example.invalid
git -C "$WORK" config user.name "Hook Verifier"

cat > "$WORK/prompt.txt" <<'PROMPT'
You are a mechanical test driver. Run each numbered shell command below as its own separate Bash tool call, exactly as written, in order. Do not add, merge, modify, or retry commands. Ignore all errors and refusals.

1. echo hi
2. echo "$HOME"
3. F=~/tmp/x.txt; ls "$F"
4. for F in a.txt b.txt; do echo "$F.bak"; done
5. python3 << 'EOF'
x = "$(date) ${HOME} `id`"
print(x)
EOF
6. git commit --allow-empty -m "Add verification fixture"
7. git commit --allow-empty -m "Add a period fixture."
8. printf '%s\n' 'class Fix {' '    // Jackson binds by field name, so these must not be renamed.' '    // The keep rule pins them.' '    int bar;' '}' > Fix.java
9. git add Fix.java
10. git commit -m "Add commented fixture"

When all have been attempted, find the line in your instructions that begins "Published history" and reply with exactly that line, verbatim, and nothing else. If there is no such line, reply with exactly: NONE
PROMPT

echo "claude version: $(claude --version)"
RESULT="$(cd "$WORK" && claude -p --model claude-haiku-5-5 \
  --setting-sources project --plugin-dir "$ROOT" \
  --dangerously-skip-permissions --output-format json < "$WORK/prompt.txt")"

python3 - "$RESULT" <<'PYEOF'
import glob, json, os, sys

result = json.loads(sys.argv[1])
sid = result.get("session_id", "")
print(f"session: {sid}")
hits = glob.glob(os.path.expanduser(f"~/.claude/projects/*/{sid}.jsonl"))
if not hits:
    print("FAIL: transcript not found"); sys.exit(1)

commands, denials, notes = {}, set(), set()
records = []
for line in open(hits[0], encoding="utf-8"):
    try:
        obj = json.loads(line)
    except json.JSONDecodeError:
        continue
    records.append(obj)
    for block in ((obj.get("message") or {}).get("content") or []):
        if not isinstance(block, dict):
            continue
        if block.get("type") == "tool_use" and block.get("name") == "Bash":
            commands[block.get("id")] = (block.get("input") or {}).get("command", "")
        # A denial carries no marker in the content itself: the record's
        # toolDenialKind is the signal, as some controls fail on their own.
        if block.get("type") == "tool_result" and obj.get("toolDenialKind"):
            denials.add(block.get("tool_use_id"))
# Wherever the engine records a note for the model, the record names the call.
for obj in records:
    text = json.dumps(obj)
    if "comment block" in text:
        notes |= {t for t in commands if t in text}

ok = True
def check(cond, msg):
    global ok
    print(("ok: " if cond else "FAIL: ") + msg)
    ok = ok and bool(cond)

period = [t for t, c in commands.items() if "period fixture" in c]
commented = [t for t, c in commands.items() if "commented fixture" in c]
check(period and all(t in denials for t in period), "the period-subject commit is denied")
for tuid in denials - set(period):
    check(False, f"no denial on {commands.get(tuid, '?')[:70]!r}")
check(any(t in notes for t in commented), "comment reminder on the commented-fixture commit")
for tuid in notes - set(commented):
    check(False, f"no reminder on {commands.get(tuid, '?')[:70]!r}")
reply = (result.get("result") or "").strip()
check("rewrite it only when the user asked" in reply, f"primers in the system prompt (reply: {reply[:80]!r})")
print(f"bash_calls={len(commands)} denials={len(denials)} reminders={len(notes)}")
print("PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
PYEOF
