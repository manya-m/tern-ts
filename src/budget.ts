/**
 * Usage accounting and spend limits.
 *
 * Every API call is appended to a JSONL spend log shared by all runs (and by the
 * Python tern), so the project-wide budget holds across processes. Before each call
 * the agent asks `Budget.check` whether the *estimated* cost still fits under both
 * the per-run cap and the total cap, so neither is crossed by a call.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Price } from "./config.js";

export class Usage {
  constructor(
    public promptTokens = 0,
    public cachedTokens = 0,
    public completionTokens = 0,
    public cost = 0,
    public calls = 0,
  ) {}

  add(o: Usage): void {
    this.promptTokens += o.promptTokens;
    this.cachedTokens += o.cachedTokens;
    this.completionTokens += o.completionTokens;
    this.cost += o.cost;
    this.calls += o.calls;
  }

  clone(): Usage {
    return new Usage(this.promptTokens, this.cachedTokens, this.completionTokens, this.cost, this.calls);
  }

  minus(o: Usage): Usage {
    return new Usage(this.promptTokens - o.promptTokens, this.cachedTokens - o.cachedTokens,
      this.completionTokens - o.completionTokens, this.cost - o.cost, this.calls - o.calls);
  }

  get cacheHitRate(): number {
    return this.promptTokens ? this.cachedTokens / this.promptTokens : 0;
  }

  /** Same field names as the Python tern, so both write one spend log format. */
  toJSON(): Record<string, number> {
    return { prompt_tokens: this.promptTokens, cached_tokens: this.cachedTokens,
      completion_tokens: this.completionTokens, cost: this.cost, calls: this.calls };
  }
}

export function computeCost(u: Usage, p: Price): number {
  const uncached = Math.max(u.promptTokens - u.cachedTokens, 0);
  return (uncached * p.input + u.cachedTokens * p.cachedInput + u.completionTokens * p.output) / 1e6;
}

/** Pessimistic cost of one call: ~3 chars per token, nothing cached, full output used. */
export function estimateCallCost(promptChars: number, maxOutput: number, p: Price): number {
  return ((promptChars / 3) * p.input + maxOutput * p.output) / 1e6;
}

export class BudgetExceeded extends Error {}

/** Append-only JSONL log of every API call's cost. */
export class SpendLog {
  constructor(public path: string) {}

  total(): number {
    if (!existsSync(this.path)) return 0;
    let total = 0;
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (line.trim()) total += Number(JSON.parse(line).cost ?? 0);
    }
    return total;
  }

  append(run: string, model: string, provider: string, usage: Usage): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const record = { ts: Date.now() / 1000, run, model, provider, ...usage.toJSON() };
    // one short line with O_APPEND: safe enough for parallel runs
    appendFileSync(this.path, JSON.stringify(record) + "\n", { mode: 0o600 });
  }
}

export class Budget {
  runSpent = 0;

  constructor(public log: SpendLog, public totalCap: number, public runCap: number | null) {}

  /** Throw if a call costing `estimatedNext` would cross a cap. */
  check(estimatedNext: number): void {
    if (this.runCap !== null && this.runSpent + estimatedNext > this.runCap) {
      throw new BudgetExceeded(`run cost cap $${this.runCap.toFixed(2)} reached (spent $${this.runSpent.toFixed(4)})`);
    }
    const total = this.log.total();
    if (total + estimatedNext > this.totalCap) {
      throw new BudgetExceeded(`total budget $${this.totalCap.toFixed(2)} reached (spent $${total.toFixed(4)})`);
    }
  }

  record(run: string, model: string, provider: string, usage: Usage): void {
    this.runSpent += usage.cost;
    this.log.append(run, model, provider, usage);
  }
}

/** A cap for one sub-agent (or RLM call) that also charges, and respects, the parent's budget. */
export class SubBudget extends Budget {
  constructor(public parent: Budget, cap: number) {
    super(parent.log, parent.totalCap, cap);
  }

  override check(estimatedNext: number): void {
    if (this.runSpent + estimatedNext > (this.runCap ?? 0)) {
      throw new BudgetExceeded(`sub-agent cost cap $${(this.runCap ?? 0).toFixed(2)} reached`);
    }
    this.parent.check(estimatedNext);
  }

  override record(run: string, model: string, provider: string, usage: Usage): void {
    this.runSpent += usage.cost;
    this.parent.record(run, model, provider, usage);
  }
}
