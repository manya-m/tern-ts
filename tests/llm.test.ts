import { describe, expect, it } from "vitest";
import { PRICES } from "../src/config.js";
import { LLMClient, LLMError } from "../src/llm.js";
import { defaultUsage, textReply, toolReply } from "./fakeApi.js";
import { useEnv } from "./helpers.js";

const env = useEnv();
const hi = [{ role: "user", content: "hi" }];
const client = () => new LLMClient(env.settings, 5, 0.01);

describe("LLMClient", () => {
  it("streams text and reports usage", async () => {
    env.api.queue(textReply("Hello there, world", { usage: defaultUsage(1200, 1000, 30, 0.00042) }));
    const seen: string[] = [];
    const c = await client().complete(hi, [], { onText: (t) => seen.push(t) });
    expect(c.content).toBe("Hello there, world");
    expect(seen.join("")).toBe(c.content);
    expect(seen.length).toBeGreaterThan(1);
    expect(c.finishReason).toBe("stop");
    expect([c.usage.promptTokens, c.usage.cachedTokens, c.usage.completionTokens]).toEqual([1200, 1000, 30]);
    expect(c.usage.cost).toBeCloseTo(0.00042, 10);
  });

  it("reassembles fragmented tool calls", async () => {
    env.api.queue(toolReply([["c1", "read_file", { path: "a.py" }], ["c2", "bash", { command: "echo 'x y z' && ls -la /tmp" }]]));
    const c = await client().complete(hi, []);
    expect(c.toolCalls.map((t) => [t.id, t.name])).toEqual([["c1", "read_file"], ["c2", "bash"]]);
    expect(JSON.parse(c.toolCalls[1].arguments)).toEqual({ command: "echo 'x y z' && ls -la /tmp" });
    expect(c.toMessage().tool_calls[0].function.arguments).toBe('{"path":"a.py"}');
  });

  it("pins the provider without fallbacks", async () => {
    env.settings.model = "some/model";
    env.settings.provider = "siliconflow/fp8";
    env.api.queue(textReply("ok"));
    await client().complete(hi, []);
    const body = env.api.requests[0];
    expect(body.model).toBe("some/model");
    expect(body.provider).toEqual({ order: ["siliconflow/fp8"], allow_fallbacks: false, require_parameters: true });
    expect(body.stream).toBe(true);
    expect(body.usage).toEqual({ include: true });
    expect(env.api.authHeaders[0]).toBe("Bearer test-key");
  });

  it("lets the router choose when no provider is set", async () => {
    env.settings.provider = "";
    env.api.queue(textReply("ok"));
    await client().complete(hi, []);
    expect(env.api.requests[0].provider).toBeUndefined();
  });

  it.each([429, 500, 502, 503])("retries transient HTTP %i", async (status) => {
    env.api.queue({ status, body: "busy" }, { status, body: "busy" }, textReply("finally"));
    expect((await client().complete(hi, [])).content).toBe("finally");
    expect(env.api.requests.length).toBe(3);
  });

  it("retries an error inside the stream and an empty stream", async () => {
    env.api.queue({ rawLines: ['data: {"error": {"message": "provider overloaded"}}'] }, { rawLines: [] }, textReply("ok"));
    expect((await client().complete(hi, [])).content).toBe("ok");
    expect(env.api.requests.length).toBe(3);
  });

  it("gives up after max retries", async () => {
    env.api.queue(...Array(6).fill({ status: 503, body: "down" }));
    await expect(client().complete(hi, [])).rejects.toThrow(/giving up after 6 attempts/);
  });

  it("does not retry client errors", async () => {
    env.api.queue({ status: 401, body: '{"error": "bad key"}' }, textReply("never"));
    await expect(client().complete(hi, [])).rejects.toThrow(LLMError);
    expect(env.api.requests.length).toBe(1);
  });

  it("computes the cost when the API does not report it", async () => {
    PRICES["test/model|"] = { input: 1, output: 2, cachedInput: 0.1 };
    env.settings.model = "test/model";
    env.settings.provider = "";
    env.api.queue(textReply("ok", { usage: defaultUsage(1_000_000, 400_000, 1_000_000, null) }));
    const c = await client().complete(hi, []);
    expect(c.usage.cost).toBeCloseTo(0.6 + 0.04 + 2.0, 9);
  });

  it("sends reasoning effort only when set", async () => {
    env.api.queue(textReply("a"), textReply("b"));
    await client().complete(hi, []);
    env.settings.reasoning = "high";
    await client().complete(hi, []);
    expect(env.api.requests[0].reasoning).toBeUndefined();
    expect(env.api.requests[1].reasoning).toEqual({ effort: "high" });
  });

  it("rides out a network outage, then gives up", async () => {
    const c = new LLMClient(env.settings, 5, 0.001, 10);
    const real = (c as any).streamOnce.bind(c);
    let fails = 12; // far more than maxRetries: connection errors have their own patience
    (c as any).streamOnce = async (...a: any[]) => {
      if (fails > 0) { fails--; throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); }
      return real(...a);
    };
    env.api.queue(textReply("back online"));
    expect((await c.complete(hi, [])).content).toBe("back online");
    fails = 1e9;
    c.networkPatience = 0.01;
    await expect(c.complete(hi, [])).rejects.toThrow(/network unreachable/);
  });

  it("can be cancelled", async () => {
    env.api.queue({ ...textReply("slow"), delayMs: 2000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const start = Date.now();
    await expect(client().complete(hi, [], { signal: ac.signal })).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(1500);
  });
});
