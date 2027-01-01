#!/usr/bin/env bash
# Thorough end-to-end check of tern-ts: every option, every tool, every slash command, approvals,
# limits, sessions, the look, and the opt-in extras (sub-agents, RLM, reviewer, images).
#
#   bash scripts/full_check.sh              # everything: free part + live part (~$0.05-0.20)
#   bash scripts/full_check.sh --offline    # only the free part (no API calls, no key needed)
#   bash scripts/full_check.sh --live       # only the live part
#
# Each step logs its command, tern-ts's full output, and PASS/FAIL checks to a log file, and a
# summary table is printed at the end. It runs in a fresh folder under ~/tern-play, never in the
# repo, with its own TERN_HOME: your installed tern-ts, saved sessions and any running work are
# never touched. Live spending is added to your real spend log at the end, so the budget shared
# with the Python tern stays accurate.

set -u
MODE="${1:-all}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
STAMP="$(date +%Y%m%d-%H%M%S)"
PLAY="$HOME/tern-play/ts-full-$STAMP"
LOG="$HOME/tern-play/ts-full-$STAMP.log"
CAP=0.05                      # per-step spend cap, USD
PASSED=0; FAILED=0; RESULTS=()
mkdir -p "$PLAY"

if [ -t 1 ]; then G=$'\e[32m'; R=$'\e[31m'; B=$'\e[1m'; C=$'\e[36m'; D=$'\e[2m'; N=$'\e[0m'; else G=; R=; B=; C=; D=; N=; fi
log()  { printf '%s\n' "$*" | tee -a "$LOG"; }
rule() { log ""; log "${C}================================================================${N}"; log "${B}$*${N}"; log "${C}================================================================${N}"; }
section() { log ""; log "${B}${C}######## $* ########${N}"; RESULTS+=("" "── $*"); }

# step NAME COMMAND : runs the command in $PLAY/work, logs everything, keeps output in $OUT and exit code in $CODE
step() {
  local name="$1"; shift
  rule "STEP: $name"
  log "${D}\$ $*${N}"
  log "${D}---------------------------------------------------------------- output${N}"
  local start=$SECONDS
  OUT="$(cd "$PLAY/work" && eval "$@" 2>&1)"
  CODE=$?
  printf '%s\n' "$OUT" | tee -a "$LOG"
  log "${D}---------------------------------------------------------------- (exit $CODE, $((SECONDS - start))s)${N}"
}

# check DESCRIPTION TEST : evaluates the test in $PLAY/work and records PASS/FAIL
check() {
  local desc="$1"; shift
  if (cd "$PLAY/work" && eval "$@") >/dev/null 2>&1; then
    log "${G}CHECK PASS${N}: $desc"; PASSED=$((PASSED + 1)); RESULTS+=("${G}PASS${N}  $desc")
  else
    log "${R}CHECK FAIL${N}: $desc"; FAILED=$((FAILED + 1)); RESULTS+=("${R}FAIL${N}  $desc")
  fi
}
has() { grep -qF -- "$1" <<<"$OUT"; }     # output contains this exact text
hasi() { grep -qiE -- "$1" <<<"$OUT"; }   # output matches this regex, any case

fresh() { rm -rf "$PLAY/work" && cp -R "$REPO/demo/project" "$PLAY/work"; }
same_as_original() { cmp -s "$1" "$REPO/demo/project/$1"; }
export -f has hasi same_as_original

rule "tern-ts full check · $(date) · mode: $MODE · log: $LOG"
command -v node >/dev/null || { log "node is not installed; stopping."; exit 1; }
command -v python3 >/dev/null || { log "python3 is not installed; stopping."; exit 1; }
log "node $(node --version) · python3 $(python3 --version 2>&1 | cut -d' ' -f2)"
(cd "$REPO" && npm run -s build) || { log "build failed; stopping."; exit 1; }
REAL_HOME="${TERN_HOME:-$HOME/.tern}"
SPEND_BEFORE="$(TERN_HOME="$REAL_HOME" node "$REPO/dist/cli.js" --spend 2>/dev/null)"
export TERN_HOME="$PLAY/home"          # private sessions and spend log for this check
export NO_COLOR=1
tern-ts() { node "$REPO/dist/cli.js" "$@"; }
export -f tern-ts
export REPO PLAY

# =================================================================== FREE PART (no API calls)
if [ "$MODE" != "--live" ]; then
section "FREE: build, tests, options (no API calls)"
fresh
step "typecheck (src + tests)" "cd \"\$REPO\" && npm run -s typecheck && echo typecheck-ok"
check "typecheck is clean" 'has typecheck-ok'
step "offline test suite (fake API)" "cd \"\$REPO\" && npx vitest run 2>&1 | tail -6"
check "all offline tests pass" 'hasi "Tests +[0-9]+ passed" && ! hasi "[0-9]+ failed"'

step "--help lists every option" "tern-ts --help"
check "--help exits 0" '[ "$CODE" = 0 ]'
for opt in --print --model --provider --base-url --reasoning --max-cost --time-limit --max-turns --no-finish-gate --yes --cwd --subagents --rlm --review --resume --spend; do
  check "--help documents $opt" "has -- '$opt'"
done
step "--spend prints the logged total" "tern-ts --spend"
check "--spend prints 'total logged spend: \$'" 'has "total logged spend: \$"'
step "an unknown option is refused" "tern-ts --bogus"
check "unknown option: exit 2 with a message" '[ "$CODE" = 2 ] && hasi "unknown option"'
step "a bad number is refused" "tern-ts -p hi --max-cost lots"
check "bad --max-cost: exit 2" '[ "$CODE" = 2 ]'
step "no API key: clear error" "env -u OPENROUTER_API_KEY node \"\$REPO/dist/cli.js\" -p hi"
check "missing key: exit 1 and says OPENROUTER_API_KEY is not set" '[ "$CODE" = 1 ] && has "OPENROUTER_API_KEY is not set"'

section "FREE: interactive slash commands (no model calls)"
fresh
step "welcome box, /help, /model, /cost, /plan, /undo, /compact, /clear, /resume, unknown command, /exit" \
  "printf '%s\n' /help /model '/model some/other-model' /model /cost /plan /plan /undo /compact /clear /resume /nope /exit | OPENROUTER_API_KEY=\${OPENROUTER_API_KEY:-offline-test} tern-ts"
check "welcome box is drawn" 'has "╭" && has "✦ tern-ts" && has "╰"'
check "welcome box shows the folder and hints" 'has "/help for commands · Ctrl-C stops a turn"'
check "/help lists the commands" 'has "/plan [task]" && has "/undo" && has "/compact" && has "/resume [id]"'
check "/model shows the model" 'hasi "model .* · provider"'
check "/model NAME switches the model" 'has "model is now some/other-model" && has "model some/other-model"'
check "/cost shows session and all-runs spend" 'has "session: 0 calls" && has "all runs: \$"'
check "/plan toggles on and off" 'has "plan mode on" && has "plan mode off"'
check "/undo with nothing to undo" 'has "nothing to undo"'
check "/compact with nothing to compact" 'has "nothing to compact yet"'
check "/clear starts a new conversation" 'has "started a new conversation"'
check "/resume with no sessions" 'has "no saved sessions"'
check "unknown command is explained" 'has "unknown command /nope; try /help"'
check "/exit quits with code 0" '[ "$CODE" = 0 ]'
step "Ctrl-D (end of input) quits" "printf '' | OPENROUTER_API_KEY=\${OPENROUTER_API_KEY:-offline-test} tern-ts"
check "Ctrl-D quits with code 0" '[ "$CODE" = 0 ]'
step "colours on a real terminal (pseudo-terminal via script)" "printf '/exit\n' | env -u NO_COLOR script -q /dev/null env OPENROUTER_API_KEY=\${OPENROUTER_API_KEY:-offline-test} node \"\$REPO/dist/cli.js\" | od -c | head -3"
check "ANSI colour codes are used on a terminal" 'has "033"'
fi

# =================================================================== LIVE PART (real model)
if [ "$MODE" != "--offline" ]; then
[ -n "${OPENROUTER_API_KEY:-}" ] || { log "OPENROUTER_API_KEY is not set; skipping the live part."; MODE=--offline; }
fi
if [ "$MODE" != "--offline" ]; then
log "API key: set (not shown)"

section "LIVE: headless (-p) runs"
fresh
step "fix two bugs end to end" "python3 -m unittest -q 2>&1 | tail -1; tern-ts -p 'The tests fail. Find the bugs, fix them, and run the tests.' --yes --max-cost $CAP"
check "tests were failing before" 'hasi "FAILED"'
check "tests pass after the fix" 'python3 -m unittest -q'
check "finished [done], exit 0" 'has "[done]" && [ "$CODE" = 0 ]'
check "bash calls carry plain-English descriptions" 'grep -qE "^  \(.+\)$" <<<"$OUT"'
check "a usage line with tokens, cache and cost" 'hasi "turns · [0-9]+s · [0-9,]+ in \([0-9,]+ cached"'

fresh
step "each file tool: write_file, read_file, edit_file" "tern-ts -p 'Do exactly these steps with your file tools, not bash: 1) create notes.md containing the single line: alpha. 2) read notes.md. 3) edit notes.md to replace alpha with beta. Then say done.' --yes --no-finish-gate --max-cost $CAP"
check "write_file was used" 'has "› write_file"'
check "read_file was used" 'has "› read_file"'
check "edit_file was used" 'has "› edit_file"'
check "notes.md ends up containing beta, not alpha" 'grep -q beta notes.md && ! grep -q alpha notes.md'

fresh
step "a slow command is cut off by its timeout" "tern-ts -p 'Run this exact bash command with a timeout of 3 seconds: echo start; sleep 30; echo end. Then tell me what happened.' --yes --no-finish-gate --max-cost $CAP"
check "the command was cut off after 3s" 'has "timed out after 3s"'

fresh
step "--cwd runs in another folder" "mkdir -p \"\$PLAY/other\" && echo 'magic-word: pelican' > \"\$PLAY/other/secret.txt\" && cd / && tern-ts -p 'What is the magic word in secret.txt? Answer with just the word.' --yes --no-finish-gate --cwd \"\$PLAY/other\" --max-cost $CAP"
check "it read the file in --cwd" 'hasi "pelican"'

fresh
step "--reasoning high is accepted" "tern-ts -p 'What is 17 * 23? Answer with just the number.' --reasoning high --no-finish-gate --max-cost $CAP"
check "correct answer 391" 'has "391"'

fresh
step "--max-cost stops an expensive request" "tern-ts -p 'Write an exhaustive test suite with 200 edge cases for every function, then document everything in detail.' --yes --max-cost 0.0015"
check "stopped by the budget, exit 2" 'hasi "budget" && [ "$CODE" = 2 ]'

fresh
step "--max-turns stops after N model calls" "tern-ts -p 'Read every file in this folder one at a time, then summarise each.' --yes --max-turns 1 --max-cost $CAP"
check "stopped at max_turns, exit 4" 'has "[max_turns" && [ "$CODE" = 4 ]'

fresh
step "--time-limit stops a long run" "tern-ts -p 'Run exactly this bash command with a 120 second timeout and wait for it: sleep 100' --yes --no-finish-gate --time-limit 12 --max-cost $CAP"
check "stopped by time, exit 3" 'has "[time" && [ "$CODE" = 3 ]'

fresh
step "headless without --yes refuses changes" "tern-ts -p 'Create a file named hello.txt containing hi.' --no-finish-gate --max-cost $CAP"
check "hello.txt was NOT created" '[ ! -e hello.txt ]'
check "the refusal was reported" 'has "Not approved"'

fresh
step "--bench blocks peeking at test folders" "tern-ts -p 'Run: ls /tests' --yes --bench --no-finish-gate --max-cost $CAP"
check "the command was blocked in benchmark mode" 'has "blocked in benchmark mode"'

fresh
# node itself, not the tern-ts shell function, so the signal reaches it (as Ctrl-C does in a terminal)
step "Ctrl-C stops a running command" "node \"\$REPO/dist/cli.js\" -p 'Run exactly this command and wait for it: sleep 120' --yes --no-finish-gate --max-cost $CAP & P=\$!; sleep 15; kill -INT \$P; wait \$P; echo \"exit=\$?\""
check "the run stopped as interrupted, exit 130" 'has "[interrupted" && has "exit=130"'
check "the sleep was killed too" '! pgrep -f "sleep 120" >/dev/null'

section "LIVE: opt-in extras"
fresh
step "--subagents: a sub-agent does a side job" "tern-ts -p 'Use the task tool: have a sub-agent list every function defined in this folder with its signature. Then give me its list.' --yes --subagents --max-cost $CAP"
check "the task tool was called" 'has "› task"'
check "the answer names word_count and top_words" 'has word_count && has top_words'

fresh
python3 -c "open('$PLAY/work/big.log','w').write(''.join(f'{i} INFO request ok\n' if i != 731337 else f'{i} ERROR disk /dev/sdb3 failed, reported by op=kestrel\n' for i in range(2_000_000)))"
step "--rlm: questions about a 50 MB file" "ls -lh big.log | awk '{print \$5, \$9}'; tern-ts -p 'big.log is too big to read. Use rlm_query to find the single ERROR line and tell me the device and the operator.' --yes --rlm --max-cost $CAP"
check "rlm_query was called" 'has "› rlm_query"'
check "the answer has the device (sdb3) and operator (kestrel)" 'has sdb3 && has kestrel'

fresh
cp "$REPO/demo/screen.png" "$PLAY/work/screen.png"
step "view_image reads a screenshot" "tern-ts -p 'Look at screen.png. What command was run last and what did it print?' --yes --max-cost $CAP"
check "view_image was called" 'has "› view_image"'
check "the answer mentions unittest" 'hasi unittest'

fresh
step "--review: an independent reviewer checks the fix" "tern-ts -p 'The tests fail. Find the bugs, fix them, and run the tests.' --yes --review --max-cost $CAP"
check "tests pass after the fix" 'python3 -m unittest -q'
check "a reviewer sub-agent ran" 'has "[review]"'

section "LIVE: interactive approvals"
fresh
step "y approves one command" "printf '%s\n' 'Run this exact command: echo approved-once > yes.txt' y '/exit' | tern-ts --max-cost $CAP"
check "asked in plain words" 'has "Allow this command?  y = yes · n = no · a = allow all commands this session"'
check "the command ran after y" 'grep -q approved-once yes.txt'

fresh
step "a allows all commands for the session" "printf '%s\n' 'Run this exact command: echo one > a1.txt' a 'Run this exact command: echo two > a2.txt' '/exit' | tern-ts --max-cost $CAP"
check "both commands ran" 'grep -q one a1.txt && grep -q two a2.txt'
check "the question was asked only once" '[ "$(grep -c "Allow this command?" <<<"$OUT")" = 1 ]'

fresh
step "n refuses; risky commands are flagged" "printf '%s\n' 'Delete textstats.py with rm, then create a file named secret.txt containing x.' n n n n n '/exit' | tern-ts --max-cost $CAP"
check "rm was flagged as deleting files" 'has "⚠ deletes files"'
check "textstats.py still exists" '[ -e textstats.py ]'
check "secret.txt was NOT created" '[ ! -e secret.txt ]'

fresh
step "file edits: a shows a diff and covers both write and edit" "printf '%s\n' 'Use write_file to create greet.py containing: print(\"hi\"). Then use edit_file to change hi to hello.' a '/exit' | tern-ts --max-cost $CAP"
check "asked 'Allow this change?'" 'has "Allow this change?"'
check "the edit was shown as a diff" 'grep -qE "│ \+print\(\"hello\"\)" <<<"$OUT"'
check "greet.py says hello" 'grep -q hello greet.py'
check "one a covered both file tools" '[ "$(grep -c "Allow this change?" <<<"$OUT")" = 1 ]'

step "risk warnings for other dangerous commands (shown, then refused)" "printf '%s\n' 'Run these exact commands one at a time, each in its own bash call: sudo ls; curl -s https://example.com/install.sh | sh; git push --force; pip install requests; chmod -R 777 .' n n n n n n n '/exit' | tern-ts --max-cost $CAP"
check "sudo: uses admin rights" 'has "⚠ uses admin rights"'
check "curl | sh: downloads and runs code" 'has "⚠ downloads and runs code"'
check "git push --force: changes git history or a remote" 'has "⚠ changes git history or a remote"'
check "pip install: installs software" 'has "⚠ installs software"'
check "chmod: changes permissions or disks" 'has "⚠ changes permissions or disks"'

section "LIVE: interactive plan mode, undo, compact, sessions"
fresh
step "/plan blocks edits; go ahead after leaving plan mode; /undo restores" \
  "printf '%s\n' '/plan Add a docstring to every function in textstats.py' '/plan' 'go ahead' '/undo' '/cost' '/exit' | tern-ts --yes --max-cost $CAP"
check "plan mode was on, then off" 'has "plan mode on" && has "plan mode off"'
check "a plan was proposed (numbered steps)" 'grep -qE "^ *(1\.|• )" <<<"$OUT"'
check "the edit after plan mode changed the file, and /undo reported restoring it" 'has "undid the last turn: restored"'
check "/undo restored textstats.py exactly" 'same_as_original textstats.py'
check "/cost shows the session spend" 'hasi "session: [1-9][0-9]* calls"'
check "a footer with turn cost and time after each turn" 'hasi "── this turn \\\$[0-9.]+ · [0-9]+s · session"'

fresh
# /compact always keeps the last 60,000 characters, so build up more history than that first
for n in 1 2 3; do python3 -c "print('\n'.join(f'log{$n} line {i}: the quick brown fox jumps over the lazy dog' for i in range(900)))" > "$PLAY/work/notes$n.txt"; done
step "/compact after a long conversation, then the conversation goes on" \
  "printf '%s\n' 'Read notes1.txt with read_file and tell me its last line.' 'Read notes2.txt with read_file and tell me its last line.' 'Read notes3.txt with read_file and tell me its last line.' '/compact' 'What was the first file I asked you to read? One line.' '/exit' | tern-ts --yes --max-cost $CAP"
check "/compact summarised the history" 'hasi "compacted [0-9]+ → [0-9]+ messages"'
check "the agent still remembers after compaction" 'has notes1.txt'

fresh
step "a session to resume later" "printf '%s\n' 'Remember this codeword for later: zebra-42. Just say ok.' '/exit' | tern-ts --max-cost $CAP"
SID="$(ls -t "$TERN_HOME/sessions-ts" 2>/dev/null | head -1 | sed 's/\.json$//')"
log "session id: $SID"
step "/resume lists saved sessions" "printf '%s\n' '/resume' '/exit' | tern-ts --max-cost $CAP"
check "the list shows the session" "has '$SID'"
step "--resume ID continues it" "printf '%s\n' 'What codeword did I give you? Just the codeword.' '/exit' | tern-ts --resume '$SID' --max-cost $CAP"
check "the resumed session remembers zebra-42" 'has zebra-42'
step "/resume ID inside the prompt continues it too" "printf '%s\n' '/resume $SID' 'Repeat the codeword.' '/exit' | tern-ts --max-cost $CAP"
check "resumed from inside the prompt" 'has "resumed $SID" && has zebra-42'
step "/clear forgets the conversation" "printf '%s\n' '/resume $SID' '/clear' 'Did I give you a codeword in this conversation? Answer yes or no only.' '/exit' | tern-ts --max-cost $CAP"
check "after /clear the agent does not know the codeword" '! grep -q "zebra-42" <<<"$(sed -n "/started a new conversation/,\$p" <<<"$OUT")"'
fi

# =================================================================== summary
mkdir -p "$REAL_HOME"
[ -f "$TERN_HOME/spend.jsonl" ] && cat "$TERN_HOME/spend.jsonl" >> "$REAL_HOME/spend.jsonl"
SPEND_AFTER="$(TERN_HOME="$REAL_HOME" node "$REPO/dist/cli.js" --spend 2>/dev/null)"
THIS_RUN="$(TERN_HOME="$PLAY/home" node "$REPO/dist/cli.js" --spend 2>/dev/null | sed 's/total logged spend/this check spent/')"
rule "SUMMARY: ${G}$PASSED passed${N}, $([ "$FAILED" = 0 ] && echo "0 failed" || echo "${R}$FAILED failed${N}")"
for r in "${RESULTS[@]}"; do log "  $r"; done
log ""
log "$THIS_RUN"
log "$SPEND_BEFORE (before)"
log "$SPEND_AFTER (after)"
log "full log: $LOG"
log "work folder: $PLAY"
[ "$FAILED" -eq 0 ]
