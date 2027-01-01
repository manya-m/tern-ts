/** The agent loop: ask the model, run the tools it calls, feed results back, repeat. */

import { randomUUID } from "node:crypto";
import { Budget, BudgetExceeded, Usage, estimateCallCost } from "./budget.js";
import { priceOf, type Settings } from "./config.js";
import { KEEP_RECENT_CHARS, KEEP_RECENT_CHARS_MANUAL, SUMMARY_REQUEST, compacted, recentStart, trimToolOutput } from "./context.js";
import { shq } from "./exec.js";
import { Completion, LLMClient, LLMError, type Message, type ToolCall } from "./llm.js";
import { FINISH_GATE, LoopDetector, WRAP_UP_AT, wrapUpNote } from "./nudges.js";
import { ToolError, schema, type Args, type Tool, type ToolContext } from "./tools/index.js";

export type Approver = (tool: Tool, args: Args) => Promise<boolean>;
export const approveAll: Approver = async () => true;

const MAX_TRUNCATED_IN_A_ROW = 3;
const TRUNCATED_NOTE = "Your last reply was cut off because it reached the output length limit, so it was not " +
  "a finished answer and any tool call in it may be incomplete. Continue the task. Keep each " +
  "reply short: think briefly, and write large files in several smaller pieces.";
export const PLAN_NOTE = "[Plan mode is on: investigate with read-only tools, then reply with a concrete, step-by-step " +
  "plan. Do not change anything; file edits are blocked until the user leaves plan mode.]";
const EDIT_TOOLS = ["write_file", "edit_file"];
const IMAGE_TOKENS = 1_500; // rough upper bound for one image; its base64 text is not what gets billed
export const MAX_IMAGES = 8, KEEP_IMAGES = 2; // past MAX_IMAGES in context, drop all but the newest KEEP_IMAGES
const NOT_APPROVED = "Not approved: this tool call was declined. Do not retry it unchanged; try another way or explain what you need.";

export function isImageMessage(m: Message): boolean {
  return m.role === "user" && Array.isArray(m.content) && m.content.some((p: any) => p.type === "image_url");
}

/** Size of the history for cost estimates, counting each image as IMAGE_TOKENS, not its base64. */
export function promptChars(messages: Message[]): number {
  let total = 0;
  for (const m of messages) {
    if (isImageMessage(m)) {
      const text = m.content.filter((p: any) => p.type !== "image_url");
      total += JSON.stringify(text).length + (m.content.length - text.length) * IMAGE_TOKENS * 3;
    } else {
      total += JSON.stringify(m).length;
    }
  }
  return total;
}

/** Hooks for showing progress. Every method is optional. */
export interface Events {
  callStart?(): void; // a model call is about to be sent (the UI shows a spinner)
  text?(chunk: string): void;
  reasoning?(chunk: string): void;
  toolStart?(call: ToolCall, args: Args | null): void;
  toolEnd?(call: ToolCall, result: string): void;
  turnEnd?(completion: Completion, total: Usage): void;
}

export type Status = "done" | "budget" | "time" | "max_turns" | "error" | "interrupted";

export interface RunResult {
  status: Status;
  finalText: string;
  usage: Usage;
  turns: number;
  elapsed: number; // seconds
  error: string;
}

/** State before one user turn, for /undo. */
interface Checkpoint {
  nMessages: number;
  compactions: number;
  files: Map<string, Buffer | null>; // null: the file did not exist
  shellUsed: boolean;
}

export interface UndoResult {
  files: string[];
  conversation: boolean; // false if history was compacted since the checkpoint
  shellUsed: boolean;
}

export interface AgentOptions {
  settings: Settings;
  client: LLMClient;
  ctx: ToolContext;
  tools: Tool[];
  budget: Budget;
  systemPrompt: string;
  approver?: Approver;
  events?: Events;
  maxTurns?: number | null;
}

class TimeUp extends Error {}

export class Agent {
  settings: Settings;
  client: LLMClient;
  ctx: ToolContext;
  tools: Tool[];
  budget: Budget;
  systemPrompt: string;
  approver: Approver;
  events: Events;
  maxTurns: number | null;
  runId = randomUUID().replace(/-/g, "").slice(0, 12);

  messages: Message[] = [];
  transcript: Message[] = []; // everything, never compacted
  usage = new Usage();
  compactions = 0;
  subagentRuns = 0;
  gateFired = false;
  wrapUpFired = false;
  planMode = false;
  undoEnabled = false; // the REPL turns this on
  checkpoints: Checkpoint[] = [];
  /** Called once when the model first says it is done; returns the note to send (the --review gate). */
  reviewer: ((agent: Agent, claim: string) => Promise<string | null>) | null = null;
  reviewOutcome = "";

  private nHead = 2; // system prompt + original request, always kept verbatim
  private toolCallsRun = 0;
  private loops = new LoopDetector();
  private notes: string[] = [];
  private queued: Message[] = [];
  private byName = new Map<string, Tool>();
  schemas: Record<string, any>[] = [];
  private started = Date.now();

  constructor(o: AgentOptions) {
    this.settings = o.settings;
    this.client = o.client;
    this.ctx = o.ctx;
    this.tools = [];
    this.budget = o.budget;
    this.systemPrompt = o.systemPrompt;
    this.approver = o.approver ?? approveAll;
    this.events = o.events ?? {};
    this.maxTurns = o.maxTurns ?? null;
    for (const t of o.tools) this.addTool(t);
    this.append({ role: "system", content: this.systemPrompt });
  }

  /** Register a tool before the first model call (later additions would break the cache). */
  addTool(tool: Tool): void {
    this.tools.push(tool);
    this.byName.set(tool.name, tool);
    this.schemas.push(schema(tool));
  }

  /** Swap a tool's implementation, keeping its schema (used by tests and wrappers). */
  replaceTools(tools: Tool[]): void {
    this.tools = tools;
    this.byName = new Map(tools.map((t) => [t.name, t]));
  }

  /** Add a message (such as an image) right after the current tool results. */
  queueMessage(m: Message): void {
    this.queued.push(m);
  }

  private append(m: Message): void {
    this.messages.push(m);
    this.transcript.push(m);
  }

  /** After an interruption, give every unanswered tool call a result so the history stays valid. */
  closeOpenToolCalls(reason: string): void {
    const answered = new Set(this.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role !== "assistant") continue;
      for (const c of m.tool_calls ?? []) {
        if (!answered.has(c.id)) this.append({ role: "tool", tool_call_id: c.id, content: `Error: ${reason}` });
      }
      break;
    }
  }

  remainingTime(): number | null {
    if (this.settings.timeLimit === null) return null;
    return this.settings.timeLimit - (Date.now() - this.started) / 1000;
  }

  /** Add a user message and work until the model stops calling tools. */
  async run(task: string, signal?: AbortSignal): Promise<RunResult> {
    if (this.undoEnabled) {
      this.checkpoints.push({ nMessages: this.messages.length, compactions: this.compactions, files: new Map(), shellUsed: false });
    }
    this.append({ role: "user", content: this.planMode ? `${PLAN_NOTE}\n\n${task}` : task });
    this.ctx.signal = signal;
    let turns = 0, final = "", status: Status = "done", error = "";
    let truncatedInARow = 0;
    let gateOpen = !this.settings.finishGate; // the gate fires once per task
    try {
      for (;;) {
        const remaining = this.remainingTime();
        if (remaining !== null && remaining <= 0) { status = "time"; break; }
        if (this.maxTurns !== null && turns >= this.maxTurns) { status = "max_turns"; break; }
        let completion: Completion;
        try {
          this.budget.check(this.estimateNextCall());
          completion = await this.callModel(remaining, signal);
        } catch (e) {
          if (e instanceof BudgetExceeded) { status = "budget"; error = e.message; break; }
          if (e instanceof TimeUp) { status = "time"; break; }
          if (signal?.aborted) { status = "interrupted"; break; }
          if (e instanceof LLMError) { status = "error"; error = e.message; break; }
          throw e;
        }
        turns++;
        this.append(completion.toMessage());
        const truncated = completion.finishReason === "length";
        truncatedInARow = truncated ? truncatedInARow + 1 : 0;
        if (!completion.toolCalls.length && !(truncated && truncatedInARow <= MAX_TRUNCATED_IN_A_ROW)) {
          if (gateOpen) { final = completion.content; break; }
          gateOpen = this.gateFired = true;
          let note: string | null = null;
          if (this.reviewer) note = await this.reviewer(this, completion.content || "");
          this.append({ role: "user", content: note || FINISH_GATE });
          continue;
        }
        const results = await this.runTools(completion.toolCalls);
        if (signal?.aborted) {
          this.closeOpenToolCalls("interrupted by the user");
          status = "interrupted";
          break;
        }
        completion.toolCalls.forEach((call, i) => this.append({ role: "tool", tool_call_id: call.id, content: results[i] }));
        for (const m of this.queued) this.append(m);
        this.queued = [];
        this.pruneImages();
        if (truncated) this.notes.unshift(TRUNCATED_NOTE);
        this.checkWrapUp();
        if (this.notes.length) {
          this.append({ role: "user", content: this.notes.join("\n\n") });
          this.notes = [];
        }
        if (completion.usage.promptTokens + completion.usage.completionTokens >= this.settings.compactAtTokens) {
          try {
            await this.compactNow();
          } catch (e) {
            status = e instanceof BudgetExceeded ? "budget" : "error";
            error = (e as Error).message;
            break;
          }
        }
      }
    } finally {
      this.ctx.signal = undefined;
    }
    return { status, finalText: final, usage: this.usage, turns, elapsed: (Date.now() - this.started) / 1000, error };
  }

  /** Once per run, at 80% of the time limit or cost cap, ask the model to finish up. */
  private checkWrapUp(): void {
    if (this.wrapUpFired) return;
    const s = this.settings;
    const left = this.remainingTime();
    if (s.timeLimit && left !== null && left <= (1 - WRAP_UP_AT) * s.timeLimit) {
      const used = s.timeLimit - left;
      this.notes.push(wrapUpNote("time limit", `${Math.round(used / 60)} min`, `${Math.round(left / 60)} min`));
      this.wrapUpFired = true;
    } else if (s.maxCost && this.budget.runSpent >= WRAP_UP_AT * s.maxCost) {
      this.notes.push(wrapUpNote("cost budget", `$${this.budget.runSpent.toFixed(2)}`,
        `$${(s.maxCost - this.budget.runSpent).toFixed(2)}`));
      this.wrapUpFired = true;
    }
  }

  /**
   * Keep at most MAX_IMAGES images in the history. Every call re-sends every image, so they
   * pile up. Pruning rewrites old messages (one cache miss), so it happens in batches.
   */
  private pruneImages(): void {
    const idx = this.messages.map((m, i) => (isImageMessage(m) ? i : -1)).filter((i) => i >= 0);
    if (idx.length <= MAX_IMAGES) return;
    for (const i of idx.slice(0, -KEEP_IMAGES)) {
      const text = this.messages[i].content.filter((p: any) => p.type === "text").map((p: any) => p.text).join(" ");
      this.messages[i] = { role: "user", content: `${text} (image removed from context to save space; view it again if you need it)` };
    }
  }

  /** Summarise old history now (the /compact command). Returns false if there was nothing to do. */
  compact(): Promise<boolean> {
    return this.compactNow(KEEP_RECENT_CHARS_MANUAL);
  }

  /** Restore files changed by the last turn's edit tools and drop that turn from the history. */
  async undo(): Promise<UndoResult | null> {
    const cp = this.checkpoints.pop();
    if (!cp) return null;
    for (const [path, data] of cp.files) {
      if (data === null) await this.ctx.sh(`rm -f ${shq(path)}`);
      else await this.ctx.writeBytes(path, data);
    }
    const rolledBack = cp.compactions === this.compactions;
    if (rolledBack) this.messages = this.messages.slice(0, cp.nMessages);
    this.transcript.push({ role: "system", content: "[undo]" });
    return { files: [...cp.files.keys()].sort(), conversation: rolledBack, shellUsed: cp.shellUsed };
  }

  private async snapshot(tool: Tool, args: Args): Promise<void> {
    const cp = this.checkpoints[this.checkpoints.length - 1];
    if (tool.name === "bash") {
      cp.shellUsed = true;
    } else if (EDIT_TOOLS.includes(tool.name) && args.path) {
      const path = this.ctx.resolve(args.path);
      if (cp.files.has(path)) return;
      try {
        cp.files.set(path, await this.ctx.readBytes(path));
      } catch (e) {
        if (String((e as Error).message).includes("does not exist")) cp.files.set(path, null);
      }
    }
  }

  /**
   * Replace old history with a summary the model writes itself. The summary request is
   * appended to the current history and sent with the same tools, so the whole prefix is a
   * cache hit; tool calls are disabled.
   */
  private async compactNow(keepChars = KEEP_RECENT_CHARS): Promise<boolean> {
    const start = recentStart(this.messages, this.nHead, keepChars);
    if (start <= this.nHead || start >= this.messages.length) return false;
    const request = { role: "user", content: SUMMARY_REQUEST };
    this.budget.check(this.estimateNextCall());
    const c = await this.client.complete([...this.messages, request], this.schemas, { toolChoice: "none" });
    this.usage.add(c.usage);
    this.budget.record(this.runId, this.settings.model, this.settings.provider, c.usage);
    this.messages = compacted(this.messages, this.nHead, start, c.content.trim());
    this.transcript.push(request, c.toMessage(), { role: "system", content: "[history compacted]" });
    this.compactions++;
    return true;
  }

  private async callModel(remaining: number | null, signal?: AbortSignal): Promise<Completion> {
    this.events.callStart?.();
    const signals: AbortSignal[] = [];
    if (signal) signals.push(signal);
    let timer: AbortSignal | undefined;
    if (remaining !== null) signals.push((timer = AbortSignal.timeout(Math.max(Math.ceil(remaining * 1000), 1))));
    let c: Completion;
    try {
      c = await this.client.complete(this.messages, this.schemas, {
        onText: (t) => this.events.text?.(t),
        onReasoning: (t) => this.events.reasoning?.(t),
        signal: signals.length ? AbortSignal.any(signals) : undefined,
      });
    } catch (e) {
      if (timer?.aborted && !signal?.aborted) throw new TimeUp();
      throw e;
    }
    this.usage.add(c.usage);
    this.budget.record(this.runId, this.settings.model, this.settings.provider, c.usage);
    this.events.turnEnd?.(c, this.usage);
    return c;
  }

  private estimateNextCall(): number {
    const chars = promptChars(this.messages) + JSON.stringify(this.schemas).length;
    return estimateCallCost(chars, this.settings.maxOutputTokens, priceOf(this.settings));
  }

  /** Run calls in order; consecutive read-only calls run in parallel. */
  private async runTools(calls: ToolCall[]): Promise<string[]> {
    const results: string[] = [];
    let i = 0;
    while (i < calls.length) {
      let j = i;
      while (j < calls.length && this.byName.get(calls[j].name)?.readOnly) j++;
      if (j > i) {
        results.push(...(await Promise.all(calls.slice(i, j).map((c) => this.runOne(c)))));
        i = j;
      } else {
        results.push(await this.runOne(calls[i]));
        i++;
      }
      if (this.ctx.signal?.aborted) break;
    }
    return results;
  }

  private async runOne(call: ToolCall): Promise<string> {
    let args: Args | null = null;
    let result: string;
    try {
      const tool = this.byName.get(call.name);
      if (!tool) throw new ToolError(`unknown tool '${call.name}'; available: ${[...this.byName.keys()].join(", ")}`);
      try {
        args = JSON.parse(call.arguments || "{}");
      } catch (e) {
        throw new ToolError(`arguments are not valid JSON (${(e as Error).message}); resend the call`);
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) { args = null; throw new ToolError("arguments must be a JSON object"); }
      this.events.toolStart?.(call, args);
      if (this.planMode && EDIT_TOOLS.includes(tool.name)) {
        throw new ToolError("plan mode is on, so file edits are blocked. Finish the plan; the user will leave plan mode to carry it out.");
      }
      if (!tool.readOnly && !(await this.approver(tool, args))) {
        result = NOT_APPROVED;
      } else {
        const remaining = this.remainingTime();
        if (tool.name === "bash" && remaining !== null) args.timeout = Math.max(1, Math.min(Number(args.timeout) || 120, remaining));
        if (this.undoEnabled && this.checkpoints.length) await this.snapshot(tool, args);
        for (const key of requiredOf(tool)) {
          if (!(key in args)) throw new ToolError(`missing required argument '${key}'`);
        }
        result = await tool.run(args, this.ctx);
        this.toolCallsRun++;
        result = await trimToolOutput(result, this.ctx, tool.name, this.toolCallsRun, this.byName.has("rlm_query"));
      }
    } catch (e) {
      // a tool bug must never kill the run
      result = e instanceof ToolError ? `Error: ${e.message}` : `Error: ${(e as Error).name}: ${(e as Error).message}`;
    }
    const note = this.loops.record(call.name, call.arguments || "", result);
    if (note) this.notes.push(note);
    if (args === null) this.events.toolStart?.(call, null);
    this.events.toolEnd?.(call, result);
    return result;
  }
}

// "description" on bash is asked for, but a missing one must not block the command
function requiredOf(tool: Tool): string[] {
  return (tool.parameters.required ?? []).filter((k: string) => !(tool.name === "bash" && k === "description"));
}
