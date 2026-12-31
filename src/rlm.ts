/**
 * `rlm_query`: a Recursive Language Model over a huge file (--rlm).
 *
 * The text goes into a separate Python worker process (python/rlm_worker.py) as the
 * variable `context`. A root model never sees the text itself: it writes Python to
 * inspect it and calls llm_query() / llm_query_batch() to have a sub-model read pieces.
 * Only the final answer returns to the agent. The worker is Python because models write
 * Python best for this kind of text work; tern-ts drives it over JSON lines.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Agent } from "./agent.js";
import { BudgetExceeded, SubBudget, Usage } from "./budget.js";
import type { Settings } from "./config.js";
import { LLMClient, type Message } from "./llm.js";
import { ToolError, params, type Tool } from "./tools/index.js";

export const DEFAULT_STEPS = 15, MAX_STEPS = 30;
export const DEFAULT_COST = 0.1, MAX_COST = 0.25;
const STEP_TIMEOUT = 300;
const MAX_SUB_PROMPT = 120_000;
const MAX_BATCH = 64;
const SUB_CONCURRENCY = 8;
const SHOWN_OUTPUT = 4_000;
const MAX_CONTEXT = 50_000_000;
export const FORBIDDEN = /__(subclasses|globals|builtins|class|bases|mro|code|getattribute|dict|loader|spec)__|\b(getattr|setattr|vars|globals|locals|eval|exec|compile|open|breakpoint)\s*\(/;
const CODE = /```(?:python|py)?\s*\n([\s\S]*?)```/g;
export const WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "python", "rlm_worker.py");

const fmt = (n: number) => n.toLocaleString("en-US");
const ROOT_PROMPT = (chars: number, lines: number, head: string, tail: string) => `You answer a question about a large text that is stored in the Python variable \
\`context\` (${fmt(chars)} characters, ${fmt(lines)} lines). You cannot read it directly: it is far too big. \
Instead, write Python code in a \`\`\`python block each turn. The code runs in a persistent REPL and \
you see what it prints (output over ${fmt(SHOWN_OUTPUT)} characters is cut).

Available in the REPL:
- \`context\`: the full text (a str)
- \`llm_query(prompt) -> str\`: another model reads \`prompt\` (put a piece of text and a question in \
it, at most ~${fmt(MAX_SUB_PROMPT)} characters) and returns its answer
- \`llm_query_batch(prompts) -> list[str]\`: the same for many prompts, run in parallel (up to ${MAX_BATCH})
- \`FINAL(answer)\`: call this with your final answer when you are sure
- modules: re, json, math, collections, itertools, statistics, string, textwrap, heapq, bisect, \
functools, datetime, operator, difflib (no files, network or subprocesses)

Strategy: look at the structure first (length, a few lines, separators), narrow down with string \
operations and regular expressions, and use llm_query only on the parts that need reading. For \
questions that need the whole text, split it into chunks and use llm_query_batch, then combine \
the answers in code. Be exact. Start of the text:
${head}
...
End of the text:
${tail}`;

export interface RLMResult {
  answer: string | null;
  steps: number;
  usage: Usage;
  status: "done" | "steps" | "budget" | "timeout" | "error";
}

/** The Python REPL process: environment scrubbed, working directory empty. */
class Worker {
  private proc!: ChildProcessWithoutNullStreams;
  private lines!: AsyncIterator<string>;
  private rl!: Interface;

  async start(context: string, python = process.env.TERN_PYTHON || "python3"): Promise<void> {
    const cwd = mkdtempSync(join(tmpdir(), "tern-rlm-"));
    this.proc = spawn(python, ["-I", WORKER_PATH], {
      cwd, env: { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["pipe", "pipe", "ignore"] as any,
    }) as ChildProcessWithoutNullStreams;
    this.proc.on("error", () => { /* surfaced by recv() as an early exit */ });
    this.rl = createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.lines = this.rl[Symbol.asyncIterator]();
    await this.send({ type: "init", context });
    if ((await this.recv()).type !== "ready") throw new ToolError("RLM worker failed to start");
  }

  send(obj: Record<string, any>): Promise<void> {
    return new Promise((resolve, reject) => this.proc.stdin.write(JSON.stringify(obj) + "\n", (e) => (e ? reject(e) : resolve())));
  }

  async recv(): Promise<Record<string, any>> {
    const next = await this.lines.next();
    if (next.done) throw new ToolError("RLM worker exited unexpectedly (is python3 installed?)");
    return JSON.parse(next.value);
  }

  stop(): void {
    this.rl?.close();
    if (this.proc && this.proc.exitCode === null) this.proc.kill("SIGKILL");
  }
}

/** Run `tasks` with at most `limit` in flight. */
async function pool<T>(items: string[], limit: number, fn: (s: string) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

const withTimeout = <T>(p: Promise<T>, seconds: number) => new Promise<T>((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("step timeout")), seconds * 1000);
  p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

export async function runRlm(agent: Agent, context: string, question: string, maxSteps: number, maxCost: number,
  stepTimeout = STEP_TIMEOUT): Promise<RLMResult> {
  const s = agent.settings;
  const budget = new SubBudget(agent.budget, maxCost);
  const rootSettings: Settings = { ...s, finishGate: false };
  const subSettings: Settings = { ...s, model: s.subModel || s.model,
    provider: s.subModel && s.subModel !== s.model ? s.subProvider : s.provider };
  const root = new LLMClient(rootSettings), sub = new LLMClient(subSettings);
  const usage = new Usage();

  const call = async (client: LLMClient, settings: Settings, messages: Message[]) => {
    budget.check(0.002);
    const c = await client.complete(messages, []);
    usage.add(c.usage);
    budget.record(agent.runId, settings.model, settings.provider, c.usage);
    return c.content;
  };
  const subCall = (prompt: string) => call(sub, subSettings, [{ role: "user", content: prompt.slice(0, MAX_SUB_PROMPT) }]);

  const lines = context.split("\n").length;
  const messages: Message[] = [
    { role: "system", content: ROOT_PROMPT(context.length, lines, context.slice(0, 400), context.slice(-400)) },
    { role: "user", content: `Question: ${question}` },
  ];
  const worker = new Worker();
  let status: RLMResult["status"] = "steps", answer: string | null = null, steps = 0;

  const execCode = async (code: string) => {
    await worker.send({ type: "exec", code });
    for (;;) {
      const msg = await worker.recv();
      if (msg.type === "result") return msg;
      if (msg.type === "llm") {
        try {
          const texts = await pool(msg.prompts.slice(0, MAX_BATCH), SUB_CONCURRENCY, subCall);
          await worker.send({ type: "llm_result", texts });
        } catch (e) {
          await worker.send({ type: "llm_result", error: `cost limit reached: ${(e as Error).message}` });
          throw e;
        }
      }
    }
  };

  try {
    await worker.start(context);
    while (steps < maxSteps) {
      steps++;
      const reply = await call(root, rootSettings, messages);
      messages.push({ role: "assistant", content: reply });
      const blocks = [...reply.matchAll(CODE)].map((m) => m[1]);
      if (!blocks.length) {
        const m = reply.match(/FINAL:\s*([\s\S]+)/);
        if (m) { answer = m[1].trim(); status = "done"; break; }
        messages.push({ role: "user", content: "Reply with a ```python block, or FINAL: <answer>." });
        continue;
      }
      const code = blocks.join("\n\n");
      const bad = code.match(FORBIDDEN);
      if (bad) {
        messages.push({ role: "user", content: `Refused: \`${bad[0]}\` is not allowed here. Use plain string operations and the provided functions.` });
        continue;
      }
      let out: Record<string, any>;
      try {
        out = await withTimeout(execCode(code), stepTimeout);
      } catch (e) {
        if (e instanceof BudgetExceeded) throw e;
        if ((e as Error).message === "step timeout") { status = "timeout"; break; }
        throw e;
      }
      if (out.final != null) { answer = out.final; status = "done"; break; }
      let shown = (out.stdout || "") + (out.error ? `\nError:\n${out.error}` : "");
      if (shown.length > SHOWN_OUTPUT) shown = shown.slice(0, SHOWN_OUTPUT) + `\n[... output cut, ${shown.length - SHOWN_OUTPUT} more characters]`;
      messages.push({ role: "user", content: `Output:\n${shown || "(nothing printed)"}` });
    }
  } catch (e) {
    if (e instanceof BudgetExceeded) status = "budget";
    else if (e instanceof ToolError) throw e;
    else { status = "error"; answer = answer ?? `RLM failed: ${(e as Error).message}`; }
  } finally {
    worker.stop();
  }
  return { answer, steps, usage, status };
}

export function makeRlmTool(agent: Agent): Tool {
  return {
    name: "rlm_query",
    description: "Answer a question about a file too big to read (huge logs, data dumps, saved long outputs). " +
      "A separate model explores the whole file with Python code and reads pieces with sub-model " +
      "calls, then returns only the answer. Slower and costlier than grep: use it when the answer " +
      "needs understanding spread across a big file.",
    parameters: params(["path", "question"], {
      path: { type: "string" },
      question: { type: "string" },
      max_steps: { type: "integer", description: `default ${DEFAULT_STEPS}, max ${MAX_STEPS}` },
      max_cost: { type: "number", description: `USD, default ${DEFAULT_COST}, max ${MAX_COST}` },
    }),
    readOnly: true,
    async run(args, ctx) {
      const path = ctx.resolve(args.path);
      const question = String(args.question ?? "").trim();
      if (!question) throw new ToolError("question is empty");
      const data = await ctx.readBytes(path);
      if (data.length > MAX_CONTEXT) throw new ToolError(`${path} is ${fmt(data.length)} bytes; the limit is ${fmt(MAX_CONTEXT)}`);
      const steps = Math.min(Number(args.max_steps) || DEFAULT_STEPS, MAX_STEPS);
      const cap = Math.min(Number(args.max_cost) || DEFAULT_COST, MAX_COST);
      const r = await runRlm(agent, data.toString("utf8"), question, steps, cap);
      agent.usage.add(r.usage);
      return `[rlm_query on ${path}: ${r.status}, ${r.steps} steps, $${r.usage.cost.toFixed(4)}]\n${r.answer ?? "(no answer)"}`;
    },
  };
}
