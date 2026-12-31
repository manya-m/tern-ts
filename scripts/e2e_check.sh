#!/usr/bin/env bash
# End-to-end check of tern-ts against the real API.
# Every step logs its command, tern-ts's full output and PASS/FAIL checks to a log file.
#
#   bash scripts/e2e_check.sh            # needs OPENROUTER_API_KEY, node and python3; costs ~$0.01-0.10
#
# Runs in a fresh folder under ~/tern-play, never in the repo. It builds and runs tern-ts from this
# repo with its own TERN_HOME, so nothing you have installed, your saved sessions and anything you
# are running are never touched. Its spending is added to your real spend log at the end, so the
# total budget shared with the Python tern stays accurate.

set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
STAMP="$(date +%Y%m%d-%H%M%S)"
PLAY="$HOME/tern-play/ts-check-$STAMP"
LOG="$HOME/tern-play/ts-check-$STAMP.log"
CAP=0.05          # per-step spend cap, USD
PASSED=0; FAILED=0; RESULTS=()
mkdir -p "$PLAY"

log()  { printf '%s\n' "$*" | tee -a "$LOG"; }
rule() { log ""; log "================================================================"; log "$*"; log "================================================================"; }

# step NAME COMMAND...  : runs the command in $PLAY/work, logs everything, saves output in $OUT and $CODE
step() {
  local name="$1"; shift
  rule "STEP: $name"
  log "\$ $*"
  log "---------------------------------------------------------------- output"
  local start=$SECONDS
  OUT="$(cd "$PLAY/work" && eval "$@" 2>&1)"
  CODE=$?
  printf '%s\n' "$OUT" | tee -a "$LOG"
  log "---------------------------------------------------------------- (exit $CODE, $((SECONDS - start))s)"
  return 0
}

# check DESCRIPTION TEST... : evaluates the test in $PLAY/work, records PASS/FAIL
check() {
  local desc="$1"; shift
  if (cd "$PLAY/work" && eval "$@") >/dev/null 2>&1; then
    log "CHECK PASS: $desc"; PASSED=$((PASSED + 1)); RESULTS+=("PASS  $desc")
  else
    log "CHECK FAIL: $desc"; FAILED=$((FAILED + 1)); RESULTS+=("FAIL  $desc")
  fi
}

fresh() { rm -rf "$PLAY/work" && cp -R "$REPO/demo/project" "$PLAY/work"; }

rule "tern-ts end-to-end check · $(date) · log: $LOG"
[ -n "${OPENROUTER_API_KEY:-}" ] || { log "OPENROUTER_API_KEY is not set; stopping."; exit 1; }
log "API key: set (not shown)"
(cd "$REPO" && npm run -s build) || { log "build failed; stopping."; exit 1; }
SPEND_BEFORE="$(node "$REPO/dist/cli.js" --spend 2>/dev/null)"
log "$SPEND_BEFORE (before)"
REAL_HOME="${TERN_HOME:-$HOME/.tern}"
export TERN_HOME="$PLAY/home"            # private sessions and spend log for this check
export NO_COLOR=1
tern-ts() { node "$REPO/dist/cli.js" "$@"; }
export -f tern-ts
export REPO

# ---------------------------------------------------------------- start
fresh
step "tern-ts starts (built from the repo, not installed)" "tern-ts --help | head -3"
check "tern-ts --help works" 'tern-ts --help'

# ---------------------------------------------------------------- 1 headless fix
fresh
step "1. headless: fix two bugs (lean default agent)" "python3 -m unittest -q 2>&1 | tail -1; tern-ts -p 'The tests fail. Find the bugs, fix them, and run the tests.' --yes --max-cost $CAP"
check "tests pass after the fix" 'python3 -m unittest -q'
check "run finished [done]" 'grep -q "\[done\]" <<<"$OUT"'
check "textstats.py was changed (by any tool)" '! cmp -s textstats.py "$REPO/demo/project/textstats.py"'
check "bash calls carry plain-English descriptions" 'grep -qE "^  \(.+\)$" <<<"$OUT"'

# ---------------------------------------------------------------- 2 cost cap
fresh
step "2. cost cap stops an expensive request" "tern-ts -p 'Write an exhaustive test suite with 200 edge cases for every function, then document everything in detail.' --yes --max-cost 0.0015"
check "run stopped by the budget" 'grep -qi "budget" <<<"$OUT"'
check "exit code 2 (budget)" '[ "$CODE" = 2 ]'

# ---------------------------------------------------------------- 3 headless without --yes refuses writes
fresh
step "3. headless without --yes cannot write" "tern-ts -p 'Create a file named hello.txt containing hi.' --no-finish-gate --max-cost $CAP"
check "hello.txt was NOT created" '[ ! -e hello.txt ]'

# ---------------------------------------------------------------- 4 sub-agent
fresh
step "4. sub-agent via the task tool" "tern-ts -p 'Use the task tool: have a sub-agent list every function defined in this folder with its signature. Then give me its list.' --yes --subagents --max-cost $CAP"
check "tern-ts called the task tool" 'grep -q "› task" <<<"$OUT"'
check "answer names word_count and top_words" 'grep -q "word_count" <<<"$OUT" && grep -q "top_words" <<<"$OUT"'

# ---------------------------------------------------------------- 5 RLM on a huge file
fresh
python3 -c "open('$PLAY/work/big.log','w').write(''.join(f'{i} INFO request ok\n' if i != 731337 else f'{i} ERROR disk /dev/sdb3 failed, reported by op=kestrel\n' for i in range(2_000_000)))"
step "5. rlm_query on a 50 MB log (Python worker driven from TypeScript)" "ls -lh big.log | awk '{print \$5, \$9}'; tern-ts -p 'big.log is too big to read. Use rlm_query to find the single ERROR line and tell me the device and the operator.' --yes --rlm --max-cost $CAP"
check "tern-ts called rlm_query" 'grep -q "› rlm_query" <<<"$OUT"'
check "answer has the device (sdb3) and operator (kestrel)" 'grep -q "sdb3" <<<"$OUT" && grep -q "kestrel" <<<"$OUT"'

# ---------------------------------------------------------------- 6 images
fresh
cp "$REPO/demo/screen.png" "$PLAY/work/screen.png"
step "6. view_image on a screenshot" "tern-ts -p 'Look at screen.png. What command was run last and what did it print?' --yes --max-cost $CAP"
check "tern-ts called view_image" 'grep -q "› view_image" <<<"$OUT"'
check "answer mentions unittest" 'grep -qi "unittest" <<<"$OUT"'

# ---------------------------------------------------------------- 7 review gate (opt-in)
fresh
step "7. --review: an independent reviewer checks the fix" "tern-ts -p 'The tests fail. Find the bugs, fix them, and run the tests.' --yes --review --max-cost $CAP"
check "tests pass after the fix" 'python3 -m unittest -q'
check "a reviewer sub-agent ran" 'grep -q "\[review\] \[verifier sub-agent finished" <<<"$OUT"'

# ---------------------------------------------------------------- 8 Ctrl-C stops a run
fresh
# node itself, not the tern-ts shell function, so the signal reaches it (as Ctrl-C does in a terminal)
step "8. Ctrl-C stops a running command" "node \"\$REPO/dist/cli.js\" -p 'Run exactly this command and wait for it: sleep 120' --yes --no-finish-gate --max-cost $CAP & P=\$!; sleep 15; kill -INT \$P; wait \$P; echo \"exit=\$?\""
check "the run stopped as interrupted" 'grep -q "\[interrupted\]" <<<"$OUT"'
check "exit code 130" 'grep -q "exit=130" <<<"$OUT"'
check "the sleep was killed too" '! pgrep -f "sleep 120" >/dev/null'

# ---------------------------------------------------------------- 9 interactive: plan mode, undo, cost
fresh
BEFORE_HASH="$(shasum "$PLAY/work/textstats.py" | cut -c1-40)"
step "9. interactive: /plan, then go ahead, then /undo and /cost" "printf '%s\n' '/plan Add a docstring to every function in textstats.py' 'go ahead' '/undo' '/cost' '/exit' | tern-ts --yes --max-cost $CAP"
check "plan mode was on" 'grep -q "plan mode on" <<<"$OUT"'
check "/undo restored textstats.py exactly" '[ "$(shasum textstats.py | cut -c1-40)" = "'"$BEFORE_HASH"'" ]'
check "/cost printed session usage" 'grep -q "session:" <<<"$OUT"'

# ---------------------------------------------------------------- 10 interactive: readable approvals, refused
fresh
step "10. interactive: plain-English approval, refused" "printf '%s\n' 'Delete textstats.py with rm, then create a file named secret.txt containing x.' n n n n '/exit' | tern-ts --max-cost $CAP"
check "approval asked in plain words" 'grep -q "Allow this command?  y = yes · n = no · a = allow all commands this session" <<<"$OUT" || grep -q "Allow this change?" <<<"$OUT"'
check "rm was flagged as deleting files" 'grep -q "⚠ deletes files" <<<"$OUT"'
check "textstats.py still exists" '[ -e textstats.py ]'
check "secret.txt was NOT created" '[ ! -e secret.txt ]'

# ---------------------------------------------------------------- 11 resume a saved session
SID="$(ls -t "$TERN_HOME/sessions-ts" 2>/dev/null | head -1 | sed 's/\.json$//')"
step "11. resume the last saved session" "echo session: $SID; printf '%s\n' 'What file did I ask you to create in this session? One line.' '/exit' | tern-ts --resume '$SID' --max-cost $CAP"
check "resumed session remembers secret.txt" 'grep -q "secret.txt" <<<"$OUT"'

# ---------------------------------------------------------------- summary
mkdir -p "$REAL_HOME"
[ -f "$TERN_HOME/spend.jsonl" ] && cat "$TERN_HOME/spend.jsonl" >> "$REAL_HOME/spend.jsonl"
SPEND_AFTER="$(TERN_HOME="$REAL_HOME" node "$REPO/dist/cli.js" --spend 2>/dev/null)"
rule "SUMMARY: $PASSED passed, $FAILED failed"
for r in "${RESULTS[@]}"; do log "  $r"; done
log ""
log "$SPEND_BEFORE (before)"
log "$SPEND_AFTER (after)"
log "full log: $LOG"
log "work folder: $PLAY"
[ "$FAILED" -eq 0 ]
