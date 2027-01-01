# tern-ts

A small, cheap terminal coding agent in TypeScript, with **zero runtime dependencies**.
It is a full port of [tern](https://github.com/manya-m/tern), my Python agent built and measured
on Terminal-Bench, so the two behave the same way: same prompts, tools, limits and safety rules.

- ~2,500 lines of TypeScript on Node ≥ 20.15; it uses only Node's own `fetch`, `child_process` and `readline`
- 104 offline tests (vitest) against a local fake model server, including a run inside a real Docker container
- A live-check script (`scripts/e2e_check.sh`) that tests every feature against the real model, step by step
- Five tools: `bash`, `read_file`, `write_file`, `edit_file`, `view_image`
- Opt-in: sub-agents (`--subagents`), a Recursive Language Model tool (`--rlm`) and an independent
  reviewer (`--review`)
- Hard spend limits per run, per sub-agent and in total, shared with the Python tern's spend log

![tern-ts fixing two bugs in a small project: plain-English steps, coloured diffs, then the tests pass](demo/demo.gif)

*Recorded with [vhs](https://github.com/charmbracelet/vhs) from `demo/demo.tape`: one real run, $0.0005.*

> **Benchmark (self-reported, 30-task subset of Terminal-Bench 4.1):** tern-ts passed **6/30**
> for **$6.31** (DeepSeek V4.1 Flash via StepFun, $0.50 cap per task). The Python tern scored
> 6/30 for $4.50 on the same 30 tasks. Ten tasks were re-run because their first attempt never
> got a fair try (eight during an internet outage, two from a tern-ts crash since fixed); the
> first attempts are kept in the Python repo under `bench/results/final-ts/first-attempt/`. Two
> re-run trials were still cut short (killed from outside, cause not found) and count as fails.

## Quick start

```bash
git clone https://github.com/manya-m/tern-ts && cd tern-ts
npm ci && npm run build && npm link          # installs the `tern-ts` command
export OPENROUTER_API_KEY=...                 # any OpenAI-compatible API works (TERN_BASE_URL)
tern-ts                                       # interactive
tern-ts -p "make the failing test pass" --yes --max-cost 0.50     # headless
tern-ts -p "what does big.log say about disk errors?" --rlm --yes # with RLM (needs python3)
```

Edits and commands ask for approval unless you pass `--yes`, in plain words rather than raw bash:

```
● Delete the old build folder and reinstall the project
    $ rm -rf build && pip install -e .
    ⚠ deletes files
    ⚠ installs software
  Allow this command?  y = yes · n = no · a = allow all commands this session ›
```

The model writes a one-sentence description for every command, `src/approval.ts` adds the
warnings, and file edits show a coloured diff. Interactive commands: `/plan`, `/undo`,
`/compact`, `/cost`, `/model`, `/clear`, `/resume`, `/help`. Ctrl-C stops the current turn,
including any command it is running.

## How it works

```mermaid
flowchart LR
    U[you] --> A[agent loop<br/>agent.ts]
    A <-->|streamed chat + tool calls| M[(model API<br/>llm.ts)]
    A --> T[bash · read/write/edit_file · view_image]
    A -.->|--subagents| S[task: fresh copy of tern<br/>subagent.ts]
    A -.->|--rlm| R[rlm_query: Python REPL<br/>over a huge file · rlm.ts]
    A -.->|--review, first “done”| V[reviewer sub-agent]
    T & S & R --> E[Exec: local shell<br/>or docker exec]
    A --> B[budget: per run ·<br/>per sub-agent · total]
```

| file | what it does |
|---|---|
| `agent.ts` | the loop: stream a reply, run its tool calls (read-only ones in parallel), feed results back; finish gate, cut-off replies, loop detection, wrap-up warning at 80% of time or money, image pruning, plan mode, undo |
| `llm.ts` | streaming client: server-sent events, tool calls reassembled from fragments, retries with backoff, rides out network outages, cancellable |
| `context.ts` | long tool output trimmed to head and tail (full text saved to a file); history compacted at 150k tokens as a cache hit |
| `budget.ts` | cost checked before every call against the run cap and the lifetime total |
| `tools/` | the four core tools; `bash` keeps `cd` and `export` between calls and works the same in a container |
| `approval.ts`, `ui.ts`, `repl.ts` | readable approvals, terminal display with diffs, the interactive loop and slash commands |
| `subagent.ts`, `rlm.ts`, `vision.ts` | sub-agents and the reviewer, the RLM tool, `view_image` |

The system prompt never changes and history is append-only, so most input tokens come from the
provider's cache (75–97% in practice). RLM's sandbox (`python/rlm_worker.py`) stays in Python on
purpose: models write Python best for this kind of text searching, and tern-ts drives it over JSON
lines.

## Differences from the Python tern

- Benchmark tooling stays in the Python repo (Harbor only loads Python agents): its adapter
  `tern/bench/harbor_ts_agent.py` runs tern-ts and executes its commands in the task container
  through a small local HTTP bridge (`--exec-url`, `--bench`).
- No separate vision-model option; the main model looks at images itself (as in every Python run).
- Sessions are saved under `~/.tern/sessions-ts`, so the two never resume each other's sessions.
  The spend log `~/.tern/spend.jsonl` is shared on purpose, so one total budget covers both.

## Development

```bash
npm test                                          # offline tests against a local fake model API
TERN_DOCKER_TESTS=1 npx vitest run tests/docker.test.ts   # the agent driving a real container
npm run typecheck                                 # src and tests
bash scripts/e2e_check.sh                         # live checks against the real model (~$0.02)
```

MIT licence.
