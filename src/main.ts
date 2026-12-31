/** Command line logic: `tern-ts` (interactive) or `tern-ts -p "task"` (headless). */

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { LogEvents, guarded, tee, writeSummary } from "./bench.js";
import { settingsFromEnv, type Settings } from "./config.js";
import { BridgeExec } from "./exec.js";
import { LineReader, Repl, makeApprover } from "./repl.js";
import { buildAgent, spendLog } from "./session.js";
import { killBackground } from "./tools/shell.js";
import { PlainEvents, TerminalEvents, usageLine } from "./ui.js";
import type { Approver } from "./agent.js";

export const EXIT_CODES: Record<string, number> = { done: 0, error: 1, budget: 2, time: 3, max_turns: 4, interrupted: 130 };

const USAGE = `usage: tern-ts [options]            interactive
       tern-ts -p "task" [options]  run one task headless and exit

A small, cheap terminal coding agent.

options:
  -p, --print TASK      run one task headless and exit
  --model ID            model id (env TERN_MODEL)
  --provider NAME       pinned provider; '' lets the router choose (env TERN_PROVIDER)
  --base-url URL        API base URL (env TERN_BASE_URL)
  --reasoning LEVEL     low | medium | high (env TERN_REASONING)
  --max-cost USD        stop this run before it spends more than this
  --time-limit SEC      stop this run after this many seconds
  --max-turns N         stop after this many model calls
  --no-finish-gate      headless: don't make the model re-check requirements before finishing
  -y, --yes             approve every tool call without asking
  --cwd DIR             working directory (default: current)
  --subagents           add the task tool: fresh sub-agents for side jobs
  --rlm                 add rlm_query: answer questions about huge files with code
  --review              headless: an independent reviewer sub-agent checks the work before finishing
  --resume ID           interactive: continue a saved session
  --spend               print the total logged API spend and exit
  -h, --help            show this help`;

export function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      print: { type: "string", short: "p" },
      model: { type: "string" },
      provider: { type: "string" },
      "base-url": { type: "string" },
      reasoning: { type: "string" },
      "max-cost": { type: "string" },
      "time-limit": { type: "string" },
      "max-turns": { type: "string" },
      "no-finish-gate": { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      cwd: { type: "string" },
      subagents: { type: "boolean" },
      rlm: { type: "boolean" },
      review: { type: "boolean" },
      resume: { type: "string" },
      spend: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      // benchmark mode, used by the Harbor adapter (tern/bench/harbor_ts_agent.py in the Python repo)
      "task-file": { type: "string" },
      "exec-url": { type: "string" },
      "state-dir": { type: "string" },
      "instructions-file": { type: "string" },
      bench: { type: "boolean" },
      transcript: { type: "string" },
      summary: { type: "string" },
      log: { type: "string" },
    },
  }).values;
}

type Opts = ReturnType<typeof parse>;

const num = (v: string | undefined, name: string): number | null => {
  if (v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${name} needs a number, got '${v}'`);
  return n;
};

export function settingsFrom(o: Opts): Settings {
  const s = settingsFromEnv();
  if (o.model) s.model = o.model;
  if (o.provider !== undefined) s.provider = o.provider;
  if (o["base-url"]) s.baseUrl = o["base-url"];
  if (o.reasoning) {
    if (!["low", "medium", "high"].includes(o.reasoning)) throw new Error("--reasoning must be low, medium or high");
    s.reasoning = o.reasoning;
  }
  s.maxCost = num(o["max-cost"], "max-cost");
  s.timeLimit = num(o["time-limit"], "time-limit");
  s.autoApprove = !!o.yes;
  s.finishGate = (o.print !== undefined || o["task-file"] !== undefined) && !o["no-finish-gate"];
  s.subagents ||= !!o.subagents;
  s.rlm ||= !!o.rlm;
  s.reviewGate ||= !!o.review;
  return s;
}

async function headless(settings: Settings, o: Opts): Promise<number> {
  // headless never asks: without --yes, every edit and command is declined
  const approver: Approver = async () => !!o.yes;
  const task = o["task-file"] !== undefined ? readFileSync(o["task-file"], "utf8") : o.print!;
  const exec = o["exec-url"] ? new BridgeExec(o["exec-url"], process.env.TERN_EXEC_TOKEN ?? "") : undefined;
  const events = o.log ? tee(new PlainEvents(), new LogEvents(o.log)) : new PlainEvents();
  const agent = await buildAgent(settings, {
    cwd: o.cwd, exec, stateDir: o["state-dir"], events, approver,
    extraInstructions: o["instructions-file"] ? readFileSync(o["instructions-file"], "utf8") : null,
    toolWrapper: o.bench ? guarded : undefined,
  });
  agent.maxTurns = num(o["max-turns"], "max-turns");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let result = null;
  try {
    result = await agent.run(task, controller.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (o.transcript) writeFileSync(o.transcript, JSON.stringify(agent.transcript, null, 1));
    if (o.summary) writeSummary(o.summary, agent, result);
    await killBackground(agent.ctx);
  }
  if (agent.reviewOutcome) process.stderr.write(`\n[review] ${agent.reviewOutcome}\n`);
  const note = result.error ? ` (${result.error})` : "";
  process.stderr.write(`\n[${result.status}${note}] ${result.turns} turns · ${Math.round(result.elapsed)}s · ${usageLine(result.usage)}\n`);
  return EXIT_CODES[result.status];
}

async function interactive(settings: Settings, o: Opts): Promise<number> {
  const out = process.stdout;
  const reader = new LineReader(process.stdin, out);
  const agent = await buildAgent(settings, { cwd: o.cwd, events: new TerminalEvents(out), approver: makeApprover(reader, out, !!o.yes) });
  agent.maxTurns = num(o["max-turns"], "max-turns");
  agent.undoEnabled = true;
  const repl = new Repl(agent, reader, out);
  if (o.resume) repl.resume(o.resume);
  try {
    await repl.loop();
  } finally {
    reader.close();
    await killBackground(agent.ctx);
  }
  return 0;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let o: Opts;
  let settings: Settings;
  try {
    o = parse(argv);
    if (o.help) { process.stdout.write(USAGE + "\n"); return 0; }
    if (o.spend) { process.stdout.write(`total logged spend: $${spendLog().total().toFixed(4)}\n`); return 0; }
    settings = settingsFrom(o);
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n${USAGE}\n`);
    return 2;
  }
  if (!settings.apiKey) { process.stderr.write("error: OPENROUTER_API_KEY is not set\n"); return 1; }
  return o.print !== undefined || o["task-file"] !== undefined ? headless(settings, o) : interactive(settings, o);
}
