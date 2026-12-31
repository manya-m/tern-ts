/**
 * A local stand-in for the OpenRouter chat-completions endpoint. Tests queue scripted
 * replies; each request pops the next one. Every request body is recorded.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Reply {
  status?: number;
  chunks?: Record<string, any>[];
  body?: string; // for non-200 replies
  delayMs?: number;
  headers?: Record<string, string>;
  rawLines?: string[]; // sent instead of chunks, verbatim
}

export function defaultUsage(prompt = 1000, cached = 600, completion = 50, cost: number | null = 0.0001): Record<string, any> {
  const u: Record<string, any> = { prompt_tokens: prompt, completion_tokens: completion, prompt_tokens_details: { cached_tokens: cached } };
  if (cost !== null) u.cost = cost;
  return u;
}

const delta = (d: Record<string, any>) => ({ choices: [{ index: 0, delta: d, finish_reason: null }] });

export function textReply(text: string, opts: { pieces?: number; usage?: Record<string, any>; finish?: string } = {}): Reply {
  const step = Math.max(Math.floor(text.length / (opts.pieces ?? 3)), 1);
  const chunks: Record<string, any>[] = [];
  for (let i = 0; i < text.length; i += step) chunks.push(delta({ content: text.slice(i, i + step) }));
  chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: opts.finish ?? "stop" }] });
  chunks.push({ choices: [], usage: opts.usage ?? defaultUsage() });
  return { chunks };
}

/** calls: [id, name, args]. Arguments are streamed in small fragments. */
export function toolReply(calls: [string, string, Record<string, any> | string][], opts: { usage?: Record<string, any>; text?: string; finish?: string } = {}): Reply {
  const chunks: Record<string, any>[] = [];
  if (opts.text) chunks.push(delta({ content: opts.text }));
  calls.forEach(([id, name, args], index) => {
    const raw = typeof args === "string" ? args : JSON.stringify(args);
    chunks.push(delta({ tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] }));
    for (let i = 0; i < raw.length; i += 7) chunks.push(delta({ tool_calls: [{ index, function: { arguments: raw.slice(i, i + 7) } }] }));
  });
  chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: opts.finish ?? "tool_calls" }] });
  chunks.push({ choices: [], usage: opts.usage ?? defaultUsage() });
  return { chunks };
}

export class FakeAPI {
  replies: Reply[] = [];
  requests: Record<string, any>[] = [];
  authHeaders: string[] = [];
  private server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", async () => {
        this.requests.push(JSON.parse(body));
        this.authHeaders.push(String(req.headers.authorization ?? ""));
        const reply = this.replies.shift() ?? { status: 500, body: "no reply queued" };
        if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
        if ((reply.status ?? 200) !== 200) {
          res.writeHead(reply.status!, { ...reply.headers, "Content-Length": Buffer.byteLength(reply.body ?? "") });
          res.end(reply.body ?? "");
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const lines = reply.rawLines ?? [": OPENROUTER PROCESSING", ...(reply.chunks ?? []).map((c) => `data: ${JSON.stringify(c)}`), "data: [DONE]"];
        for (const line of lines) res.write(line + "\n\n");
        res.end();
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/v1`;
  }

  queue(...replies: Reply[]): void {
    this.replies.push(...replies);
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(() => r()));
  }
}
