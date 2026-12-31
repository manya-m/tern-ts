/** Settings, read from environment variables and overridden by CLI flags. */

import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
export const DEFAULT_PROVIDER = "stepfun/fp8";
export const TOTAL_BUDGET_USD = 45.0;

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
  cachedInput: number;
}

// Fallback prices, used only when the API response carries no cost.
export const PRICES: Record<string, Price> = {
  [`${DEFAULT_MODEL}|stepfun/fp8`]: { input: 0.075, output: 0.3, cachedInput: 0.0015 },
  [`${DEFAULT_MODEL}|siliconflow/fp8`]: { input: 0.075, output: 0.3, cachedInput: 0.0015 },
  [`${DEFAULT_MODEL}|deepseek`]: { input: 0.15, output: 0.6, cachedInput: 0.003 },
};
export const UNKNOWN_PRICE: Price = { input: 1.0, output: 4.0, cachedInput: 1.0 }; // deliberately pessimistic

export function priceFor(model: string, provider: string): Price {
  return PRICES[`${model}|${provider}`] ?? UNKNOWN_PRICE;
}

/** Shared with the Python tern, so one spend log and one budget cover both. */
export function ternHome(): string {
  return process.env.TERN_HOME || join(homedir(), ".tern");
}

export interface Settings {
  baseUrl: string;
  model: string;
  provider: string; // "" lets the router choose
  apiKey: string;
  totalBudget: number;
  maxCost: number | null; // per-run cap in USD
  timeLimit: number | null; // per-run cap in seconds
  maxOutputTokens: number;
  subagents: boolean; // the `task` tool
  rlm: boolean; // the `rlm_query` tool
  reviewGate: boolean; // the finish gate uses an independent reviewer sub-agent
  subModel: string | null;
  subProvider: string;
  reasoning: string | null; // low | medium | high
  finishGate: boolean; // on for headless runs
  compactAtTokens: number;
  autoApprove: boolean;
}

export function settingsFromEnv(env: NodeJS.ProcessEnv = process.env): Settings {
  return {
    baseUrl: env.TERN_BASE_URL || DEFAULT_BASE_URL,
    model: env.TERN_MODEL || DEFAULT_MODEL,
    provider: env.TERN_PROVIDER ?? DEFAULT_PROVIDER,
    apiKey: env.OPENROUTER_API_KEY || "",
    totalBudget: Number(env.TERN_TOTAL_BUDGET || TOTAL_BUDGET_USD),
    maxCost: null,
    timeLimit: null,
    maxOutputTokens: 16_000,
    subagents: env.TERN_SUBAGENTS === "1",
    rlm: env.TERN_RLM === "1",
    reviewGate: env.TERN_REVIEW_GATE === "1",
    subModel: env.TERN_SUB_MODEL || null,
    subProvider: env.TERN_SUB_PROVIDER || "",
    reasoning: env.TERN_REASONING || null,
    finishGate: env.TERN_FINISH_GATE === "1",
    compactAtTokens: Number(env.TERN_COMPACT_AT || 150_000),
    autoApprove: false,
  };
}

export function priceOf(s: Settings): Price {
  return priceFor(s.model, s.provider);
}
