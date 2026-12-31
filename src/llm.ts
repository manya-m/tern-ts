/**
 * Streaming chat-completions client for OpenRouter (or any OpenAI-compatible API).
 *
 * Handles server-sent events, reassembles tool calls that arrive in fragments,
 * retries transient failures with exponential backoff, rides out network outages,
 * and reports token usage and cost for each call.
 */

import { Usage, computeCost } from "./budget.js";
import { priceOf, type Settings } from "./config.js";

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);
const CONNECT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "ECONNRESET_BEFORE_SEND"]);

export type Message = Record<string, any>;
export type TextCallback = (chunk: string) => void;

/** A failure that retrying will not fix (bad request, auth, no credits). */
export class LLMError extends Error {}

class Retryable extends Error {
  constructor(message: string, public retryAfter: number | null = null) {
    super(message);
  }
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // raw JSON text, parsed by the agent so bad JSON becomes a tool error
}

export class Completion {
  content = "";
  reasoning = "";
  toolCalls: ToolCall[] = [];
  finishReason: string | null = null;
  usage = new Usage();

  toMessage(): Message {
    const msg: Message = { role: "assistant", content: this.content || null };
    if (this.toolCalls.length) {
      msg.tool_calls = this.toolCalls.map((c) => ({
        id: c.id, type: "function", function: { name: c.name, arguments: c.arguments },
      }));
    }
    return msg;
  }
}

/** Accumulates streamed chunks into one Completion. */
export class StreamAssembler {
  completion = new Completion();
  rawUsage: Record<string, any> | null = null;
  private calls = new Map<number, { id: string; name: string; arguments: string }>();

  feed(chunk: Record<string, any>, onText?: TextCallback, onReasoning?: TextCallback): void {
    if (chunk.error) throw new Retryable(`error in stream: ${chunk.error.message ?? JSON.stringify(chunk.error)}`);
    if (chunk.usage) this.rawUsage = chunk.usage;
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta ?? {};
      if (delta.content) {
        this.completion.content += delta.content;
        onText?.(delta.content);
      }
      const reasoning = delta.reasoning || delta.reasoning_content;
      if (reasoning) {
        this.completion.reasoning += reasoning;
        onReasoning?.(reasoning);
      }
      for (const frag of delta.tool_calls ?? []) {
        const index = frag.index ?? 0;
        if (!this.calls.has(index)) this.calls.set(index, { id: "", name: "", arguments: "" });
        const slot = this.calls.get(index)!;
        if (frag.id) slot.id = frag.id;
        slot.name += frag.function?.name ?? "";
        slot.arguments += frag.function?.arguments ?? "";
      }
      if (choice.finish_reason) this.completion.finishReason = choice.finish_reason;
    }
  }

  finish(settings: Settings): Completion {
    const c = this.completion;
    c.toolCalls = [...this.calls.entries()].sort(([a], [b]) => a - b)
      .map(([i, s]) => ({ id: s.id || `call_${i}`, name: s.name, arguments: s.arguments }));
    const u = this.rawUsage ?? {};
    c.usage = new Usage(u.prompt_tokens ?? 0, u.prompt_tokens_details?.cached_tokens ?? 0,
      u.completion_tokens ?? 0, 0, 1);
    c.usage.cost = u.cost != null ? Number(u.cost) : computeCost(c.usage, priceOf(settings));
    return c;
  }
}

export interface CompleteOptions {
  onText?: TextCallback;
  onReasoning?: TextCallback;
  toolChoice?: string;
  signal?: AbortSignal;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

/** True if the request never reached the server, so nothing was billed. */
function isConnectError(e: unknown): boolean {
  const cause = (e as any)?.cause;
  return e instanceof TypeError && cause && CONNECT_CODES.has(cause.code ?? cause.errno);
}

export class LLMClient {
  constructor(
    public settings: Settings,
    public maxRetries = 5,
    public baseDelay = 1.0, // seconds
    public networkPatience = 900, // seconds of network outage to ride out
    public timeout = 300, // seconds per request
  ) {}

  buildBody(messages: Message[], tools: Record<string, any>[], toolChoice?: string): Record<string, any> {
    const s = this.settings;
    const body: Record<string, any> = {
      model: s.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      usage: { include: true },
      max_tokens: s.maxOutputTokens,
    };
    if (tools.length) body.tools = tools;
    if (toolChoice) body.tool_choice = toolChoice;
    if (s.reasoning) body.reasoning = { effort: s.reasoning };
    if (s.provider) body.provider = { order: [s.provider], allow_fallbacks: false, require_parameters: true };
    return body;
  }

  async complete(messages: Message[], tools: Record<string, any>[], opts: CompleteOptions = {}): Promise<Completion> {
    const body = this.buildBody(messages, tools, opts.toolChoice);
    let attempt = 0, offlineTries = 0, offlineWaited = 0;
    for (;;) {
      try {
        return await this.streamOnce(body, opts);
      } catch (e) {
        if (opts.signal?.aborted || e instanceof LLMError) throw e;
        if (isConnectError(e)) {
          if (offlineWaited >= this.networkPatience) {
            throw new LLMError(`network unreachable for ${offlineWaited.toFixed(0)}s: ${(e as Error).cause ?? e}`);
          }
          const delay = Math.min(this.baseDelay * 2 ** offlineTries, 30 * this.baseDelay);
          await sleep(delay * 1000, opts.signal);
          offlineTries++;
          offlineWaited += delay;
          continue;
        }
        if (attempt >= this.maxRetries) throw new LLMError(`giving up after ${attempt + 1} attempts: ${(e as Error).message}`);
        const delay = (e instanceof Retryable && e.retryAfter) || Math.min(this.baseDelay * 2 ** attempt, 30);
        await sleep(delay * (0.75 + Math.random() / 2) * 1000, opts.signal);
        attempt++;
      }
    }
  }

  private async streamOnce(body: Record<string, any>, opts: CompleteOptions): Promise<Completion> {
    const url = this.settings.baseUrl.replace(/\/+$/, "") + "/chat/completions";
    const signals = [AbortSignal.timeout(Math.ceil(this.timeout * 1000))];
    if (opts.signal) signals.push(opts.signal);
    const resp = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.settings.apiKey}`, "Content-Type": "application/json", "X-Title": "tern" },
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
    if (resp.status !== 200) {
      const text = (await resp.text()).slice(0, 500);
      const msg = `HTTP ${resp.status}: ${text}`;
      if (RETRYABLE_STATUS.has(resp.status)) throw new Retryable(msg, retryAfter(resp));
      throw new LLMError(msg);
    }
    const asm = new StreamAssembler();
    const decoder = new TextDecoder();
    let buffer = "";
    let done = false;
    for await (const piece of resp.body as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(piece, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith("data:")) continue; // blank lines and ": keep-alive" comments
        const data = line.slice(5).trim();
        if (data === "[DONE]") { done = true; break; }
        let chunk: Record<string, any>;
        try { chunk = JSON.parse(data); } catch { continue; }
        asm.feed(chunk, opts.onText, opts.onReasoning);
      }
      if (done) break;
    }
    const completion = asm.finish(this.settings);
    if (completion.finishReason === null && !completion.content && !completion.toolCalls.length) {
      throw new Retryable("empty response");
    }
    return completion;
  }
}

function retryAfter(resp: Response): number | null {
  const v = Number(resp.headers.get("retry-after"));
  return Number.isFinite(v) && v > 0 ? Math.min(v, 60) : null;
}
