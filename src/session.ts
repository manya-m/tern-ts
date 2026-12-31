/** Wiring: build a ready-to-run Agent from settings. */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, approveAll, type Approver, type Events } from "./agent.js";
import { Budget, SpendLog } from "./budget.js";
import { ternHome, type Settings } from "./config.js";
import { LocalExec, type Exec } from "./exec.js";
import { LLMClient } from "./llm.js";
import { RLM_RULES, SUBAGENT_RULES, buildSystemPrompt, gatherEnvironment, readProjectNotes } from "./prompt.js";
import { makeRlmTool } from "./rlm.js";
import { makeTaskTool, reviewGate } from "./subagent.js";
import { ToolContext, defaultTools, type Tool } from "./tools/index.js";
import { makeViewImageTool } from "./vision.js";

export function spendLog(): SpendLog {
  return new SpendLog(join(ternHome(), "spend.jsonl"));
}

export interface BuildOptions {
  cwd?: string;
  exec?: Exec;
  stateDir?: string;
  events?: Events;
  approver?: Approver;
  tools?: Tool[];
  extraInstructions?: string | null; // e.g. benchmark mode and the task's skills
  toolWrapper?: (t: Tool) => Tool; // applied to every tool, including the ones added here
}

export async function buildAgent(settings: Settings, o: BuildOptions = {}): Promise<Agent> {
  const cwd = o.cwd || process.cwd();
  const ctx = new ToolContext(o.exec ?? new LocalExec(cwd), cwd, o.stateDir ?? mkdtempSync(join(tmpdir(), "tern-")));
  const extra: string[] = o.extraInstructions ? [o.extraInstructions] : [];
  if (settings.subagents) extra.push(SUBAGENT_RULES);
  if (settings.rlm) extra.push(RLM_RULES);
  const systemPrompt = buildSystemPrompt(await gatherEnvironment(ctx), await readProjectNotes(ctx), extra.join("\n\n") || null);
  const agent = new Agent({
    settings,
    client: new LLMClient(settings),
    ctx,
    tools: o.tools ?? defaultTools(),
    budget: new Budget(spendLog(), settings.totalBudget, settings.maxCost),
    systemPrompt,
    approver: o.approver ?? approveAll,
    events: o.events,
  });
  agent.addTool(makeViewImageTool(agent));
  if (settings.subagents) agent.addTool(makeTaskTool(agent));
  if (settings.rlm) agent.addTool(makeRlmTool(agent));
  if (settings.reviewGate) agent.reviewer = reviewGate;
  if (o.toolWrapper) agent.replaceTools(agent.tools.map(o.toolWrapper));
  return agent;
}
