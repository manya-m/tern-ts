/**
 * Sub-agents: the `task` tool (--subagents) and the independent reviewer (--review).
 *
 * A sub-agent has its own history, step limit and cost limit, and returns only a short
 * report, so the parent's context stays small. Its spending is charged to the parent's
 * budget too, so it can never push a run past the parent's cap. Sub-agents cannot start
 * sub-agents.
 */

import { Agent, approveAll } from "./agent.js";
import { SubBudget } from "./budget.js";
import type { Settings } from "./config.js";
import { LLMClient } from "./llm.js";
import { ToolContext, ToolError, params, type Tool } from "./tools/index.js";

const REPORT_CHARS = 4_000;
export const DEFAULT_STEPS = 25, MAX_STEPS = 60;
export const DEFAULT_COST = 0.05, MAX_COST = 0.15;

export const REVIEW_TOOLS = ["read_file", "view_image", "bash"];
/** The reviewer's limits: 80 steps, and a cost cap of min($0.08, 16% of the run's cap). */
export const REVIEW = { steps: 80, maxCost: 0.08, share: 0.16 };
const MAX_TASK_CHARS = 30_000;
export const NO_PROBLEMS = "NO PROBLEMS FOUND";

const VERIFIER_ROLE = "Independently check finished work against its task. You can read files, search, and " +
  "run commands with bash to test the work (run programs, compare outputs, check formats), " +
  "but do not modify, create or delete anything outside /tmp. Be concrete and skeptical: " +
  "the agent that did the work believes it is correct, and your job is to find where it is not.";

const REVIEW_JOB = (task: string, claim: string) => `Check whether this task has really been completed.

THE TASK (exactly as the agent received it):
${task}

THE AGENT'S CLOSING CLAIM:
${claim}

List the task's requirements (each path and exact file name, output format, value, command, \
behaviour and constraint). Check each one yourself with the tools: inspect the files, run the \
program or tests where you can, and compare actual results with what the task asks for. Do not \
change anything outside /tmp.

Reply with a numbered list of concrete problems, most important first, each with its evidence \
(the command you ran and what it showed). If every requirement checks out, reply exactly: \
${NO_PROBLEMS}`;

const REVIEW_NOTE = (header: string, report: string) => `Before you finish: an independent reviewer (a fresh agent that saw only the task \
and your closing claim, and checked the work with its own tools) reports:

${header}
${report}

The reviewer can be wrong, so check each point yourself. Fix every real problem and verify the \
fix. Then re-read the task once more and reply with a short final answer and no tool calls.`;

const LIMIT_REPORT = "You have reached your step, time or cost limit, so stop investigating now. Reply with " +
  "your report of what you found so far, in the format you were asked for. Say which " +
  "checks you did not get to. No tool calls.";

function verifierPrompt(parentPrompt: string): string {
  return `${parentPrompt}\n\n# You are a sub-agent (verifier)\n${VERIFIER_ROLE}\nYou were started by another ` +
    "agent, which sees only your final reply. Make that reply a short, self-contained report " +
    "(under 300 words): what you found or did, with exact paths and values, and anything left unresolved.";
}

export function childSettings(parent: Settings, costCap: number, timeLeft: number | null): Settings {
  const s: Settings = { ...parent, maxCost: costCap, timeLimit: timeLeft, finishGate: false, subagents: false, rlm: false, reviewGate: false };
  if (parent.subModel && parent.subModel !== parent.model) {
    s.model = parent.subModel;
    s.provider = parent.subProvider;
  }
  return s;
}

export interface SubResult {
  report: string;
  status: string;
  turns: number;
  cost: number;
  error: string;
}

export function header(r: SubResult, role: string): string {
  return `[${role} sub-agent finished: ${r.status}, ${r.turns} steps, $${r.cost.toFixed(4)}${r.error ? ", " + r.error : ""}]`;
}

/** Run a fresh agent on `job` with the parent's tools (optionally only `allowed`) and caps. */
export async function runSubagent(parent: Agent, role: "general" | "verifier", job: string, steps: number, cap: number,
  allowed: string[] | null, autoApprove = true): Promise<SubResult> {
  // never the spawn tool itself, so sub-agents cannot start sub-agents (no recursion)
  const tools = parent.tools.filter((t) => t.name !== "task" && (allowed === null || allowed.includes(t.name)));
  const settings = childSettings(parent.settings, cap, parent.remainingTime());
  const ctx = new ToolContext(parent.ctx.exec, parent.ctx.cwd, parent.ctx.stateDir);
  ctx.backgroundPids = parent.ctx.backgroundPids; // shared, so the parent cleans them up
  const child = new Agent({
    settings,
    client: new LLMClient(settings),
    ctx,
    tools,
    budget: new SubBudget(parent.budget, cap),
    // "general" is a plain copy of the parent: the very same system prompt
    systemPrompt: role === "general" ? parent.systemPrompt : verifierPrompt(parent.systemPrompt),
    // a task-tool sub-agent auto-approves: the human already approved the task call that started it.
    // The review gate starts on its own, so it keeps the parent's approval rules.
    approver: autoApprove ? approveAll : parent.approver,
    maxTurns: steps,
  });
  const result = await child.run(job, parent.ctx.signal);
  let report = result.finalText.trim();
  if (!report && ["budget", "max_turns", "time"].includes(result.status)) report = await finalReport(child);
  parent.usage.add(child.usage);
  parent.subagentRuns++;
  if (!report) {
    const last = [...child.messages].reverse().find((m) => m.role === "assistant" && m.content);
    report = last?.content || "(no report)";
  }
  if (report.length > REPORT_CHARS) report = report.slice(0, REPORT_CHARS) + " [report truncated]";
  return { report, status: result.status, turns: result.turns, cost: child.usage.cost, error: result.error };
}

/**
 * One last call with tools disabled, so a sub-agent cut off by its limits still reports.
 * Recorded against the budget but not checked; the history is a cache hit, so it is cheap.
 */
async function finalReport(child: Agent): Promise<string> {
  try {
    const c = await child.client.complete([...child.messages, { role: "user", content: LIMIT_REPORT }], child.schemas, { toolChoice: "none" });
    child.usage.add(c.usage);
    child.budget.record(child.runId, child.settings.model, child.settings.provider, c.usage);
    return c.content.trim();
  } catch {
    return "";
  }
}

export function makeTaskTool(parent: Agent): Tool {
  return {
    name: "task",
    description: "Start a fresh sub-agent for a self-contained job and get back its final reply. It starts " +
      "with an empty history (it does not see this conversation), so give it everything it needs " +
      "in `prompt`. By default it has your tools (except this one) and runs without asking for " +
      "approval. Use it to keep large investigations out of your own context.",
    parameters: params(["description", "prompt"], {
      description: { type: "string", description: "A short (3-5 word) label for the job" },
      prompt: { type: "string", description: "The full job description and what to report" },
      max_steps: { type: "integer", description: `Model calls allowed (default ${DEFAULT_STEPS}, max ${MAX_STEPS})` },
      max_cost: { type: "number", description: `USD allowed (default ${DEFAULT_COST}, max ${MAX_COST})` },
    }),
    async run(args) {
      if (!String(args.description ?? "").trim()) throw new ToolError("description is empty: give the job a short (3-5 word) label");
      const job = String(args.prompt ?? "").trim();
      if (!job) throw new ToolError("prompt is empty: describe the job and what the report should contain");
      const steps = Math.min(Number(args.max_steps) || DEFAULT_STEPS, MAX_STEPS);
      const cap = Math.min(Number(args.max_cost) || DEFAULT_COST, MAX_COST);
      const r = await runSubagent(parent, "general", job, steps, cap, null);
      return r.status === "done" ? r.report : `${header(r, "general")}\n${r.report}`;
    },
  };
}

/** Have a fresh verifier sub-agent check the work. Returns the note for the parent, or null. */
export async function reviewGate(parent: Agent, claim: string): Promise<string | null> {
  const task = parent.messages.find((m) => m.role === "user" && typeof m.content === "string")?.content ?? "";
  if (!task) return null;
  const cap = Math.min(REVIEW.maxCost, REVIEW.share * (parent.settings.maxCost || 0.5));
  const job = REVIEW_JOB(task.slice(0, MAX_TASK_CHARS), (claim || "(no claim given)").slice(0, 4000));
  let r: SubResult;
  try {
    r = await runSubagent(parent, "verifier", job, REVIEW.steps, cap, REVIEW_TOOLS, false);
  } catch (e) {
    // a reviewer failure must never end the run
    parent.reviewOutcome = `reviewer crashed: ${(e as Error).name}: ${(e as Error).message}`;
    return null;
  }
  parent.reviewOutcome = header(r, "verifier");
  if (r.status === "error" || !r.report.trim() || r.report === "(no report)") {
    parent.reviewOutcome += " (no usable report; fell back to self-check)";
    return null;
  }
  return REVIEW_NOTE(header(r, "verifier"), r.report);
}
