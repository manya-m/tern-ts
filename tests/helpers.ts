import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { settingsFromEnv, type Settings } from "../src/config.js";
import { LocalExec } from "../src/exec.js";
import { ToolContext } from "../src/tools/index.js";
import { FakeAPI } from "./fakeApi.js";

export interface Env {
  api: FakeAPI;
  tmp: string;
  work: string;
  settings: Settings;
  ctx: ToolContext;
}

/** Fresh fake API, temp folders and an isolated TERN_HOME for every test (never the real spend log). */
export function useEnv(): Env {
  const env = {} as Env;
  const saved = { ...process.env };
  beforeEach(async () => {
    env.tmp = mkdtempSync(join(tmpdir(), "tern-ts-test-"));
    env.work = join(env.tmp, "work");
    mkdirSync(env.work);
    process.env.TERN_HOME = join(env.tmp, "tern-home");
    process.env.OPENROUTER_API_KEY = "test-key";
    for (const v of ["TERN_MODEL", "TERN_PROVIDER", "TERN_BASE_URL", "TERN_TOTAL_BUDGET", "TERN_SUBAGENTS", "TERN_RLM", "TERN_REVIEW_GATE"]) delete process.env[v];
    env.api = await new FakeAPI().start();
    env.settings = settingsFromEnv();
    env.settings.baseUrl = env.api.url;
    env.ctx = new ToolContext(new LocalExec(env.work), env.work, join(env.tmp, "state"));
  });
  afterEach(async () => {
    await env.api.stop();
    process.env = { ...saved };
  });
  return env;
}

/** A fast client: no real waiting between retries. */
export const FAST = { baseDelay: 0.01 };

import type { Agent } from "../src/agent.js";
import type { RunResult } from "../src/agent.js";
import { buildAgent, type BuildOptions } from "../src/session.js";

export async function makeAgent(env: Env, o: BuildOptions = {}): Promise<Agent> {
  const agent = await buildAgent(env.settings, { cwd: env.work, ...o });
  agent.client.baseDelay = 0.01;
  return agent;
}

export async function runTask(env: Env, task = "do it", o: BuildOptions = {}): Promise<[Agent, RunResult]> {
  const agent = await makeAgent(env, o);
  return [agent, await agent.run(task)];
}

export function toolMessages(env: Env, i: number): string[] {
  return env.api.requests[i].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
}
