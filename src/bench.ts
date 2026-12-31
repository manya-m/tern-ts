/**
 * Benchmark mode, used by the Harbor adapter in the Python tern repo.
 *
 * Hygiene is enforced in code, with the same rule as the Python tern: the agent must never look at
 * the benchmark's tests, reference solutions, or the benchmark's own website and repository. Any
 * tool call whose arguments mention them is refused before it runs.
 */

import { appendFileSync, writeFileSync } from "node:fs";
import type { Agent, Events, RunResult } from "./agent.js";
import type { Usage } from "./budget.js";
import type { Completion, ToolCall } from "./llm.js";
import { ToolError, type Args, type Tool } from "./tools/index.js";

const BLOCKED = /terminal[-_ ]?bench|tbench|harborframework|harbor-framework|laude-institute|(?<![\w.~/-])\/(?:tests|solution|oracle)(?![\w.-])/i;

export function check(args: Args): void {
  const m = JSON.stringify(args).match(BLOCKED);
  if (m) {
    throw new ToolError(`blocked in benchmark mode: arguments mention '${m[0]}'. ` +
      "Benchmark tests, solutions and sources are off limits; solve the task yourself.");
  }
}

export function guarded(tool: Tool): Tool {
  return { ...tool, run: async (args, ctx) => { check(args); return tool.run(args, ctx); } };
}

/** A readable progress log on the host, like the Python adapter's tern.log. */
export class LogEvents implements Events {
  private start = Date.now();

  constructor(public path: string) {}

  private write(line: string): void {
    appendFileSync(this.path, `[${((Date.now() - this.start) / 1000).toFixed(1).padStart(7)}s] ${line}\n`);
  }

  toolStart(call: ToolCall, args: Args | null): void {
    this.write(`> ${call.name} ${(args ? JSON.stringify(args) : call.arguments).slice(0, 400)}`);
  }

  toolEnd(_call: ToolCall, result: string): void {
    this.write(`< ${JSON.stringify(result.slice(0, 400))}`);
  }

  turnEnd(c: Completion, total: Usage): void {
    if (c.content) this.write(`assistant: ${JSON.stringify(c.content.slice(0, 1000))}`);
    this.write(`usage: ${total.promptTokens} in, ${total.cachedTokens} cached, ${total.completionTokens} out, $${total.cost.toFixed(4)}`);
  }
}

/** Send every event to each of `all`. */
export function tee(...all: Events[]): Events {
  const each = (name: keyof Events) => (...a: unknown[]) => {
    for (const e of all) (e[name] as ((...x: unknown[]) => void) | undefined)?.apply(e, a);
  };
  return { text: each("text"), reasoning: each("reasoning"), toolStart: each("toolStart"), toolEnd: each("toolEnd"), turnEnd: each("turnEnd") };
}

/** The same fields as the Python adapter's tern-summary.json, so one runner reads both agents' results. */
export function writeSummary(path: string, agent: Agent, r: RunResult | null): void {
  const s = agent.settings, u = agent.usage;
  writeFileSync(path, JSON.stringify({
    agent: "tern-ts",
    status: r?.status ?? "killed", error: r?.error ?? "", turns: r?.turns ?? null, elapsed_sec: r?.elapsed ?? null,
    model: s.model, provider: s.provider, max_cost: s.maxCost, time_limit: s.timeLimit,
    prompt_tokens: u.promptTokens, cached_tokens: u.cachedTokens, completion_tokens: u.completionTokens,
    cost_usd: u.cost, calls: u.calls, cache_hit_rate: Math.round(u.cacheHitRate * 10000) / 10000,
    compactions: agent.compactions, finish_gate: s.finishGate, reasoning: s.reasoning,
    subagents: s.subagents, rlm: s.rlm, review_gate: s.reviewGate, subagent_runs: agent.subagentRuns,
    review_outcome: agent.reviewOutcome,
  }, null, 1));
}
