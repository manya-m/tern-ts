import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runRlm } from "../src/rlm.js";
import { defaultUsage, textReply, toolReply } from "./fakeApi.js";
import { makeAgent, runTask, useEnv } from "./helpers.js";

const env = useEnv();
const code = (src: string, usage?: Record<string, any>) => textReply("```python\n" + src + "\n```", { pieces: 1, usage });

async function rlm(context: string, question = "q?", steps = 6, cost = 0.1, timeout = 60) {
  const agent = await makeAgent(env);
  return [agent, await runRlm(agent, context, question, steps, cost, timeout)] as const;
}

describe("rlm_query (--rlm)", () => {
  it("the root model explores with code and sub-model calls", async () => {
    const ctx = Array.from({ length: 2000 }, (_, i) => `line ${i}: ${i === 777 ? "needle=42" : "hay"}`).join("\n");
    env.api.queue(
      code("print(len(context), context.count('needle'))"),
      code("i = context.index('needle')\nans = llm_query('What is the value? ' + context[i-20:i+20])\nprint(ans)"),
      textReply("42"),
      code("FINAL(ans)"),
    );
    const [agent, r] = await rlm(ctx, "What is the needle value?");
    expect([r.status, r.answer, r.steps]).toEqual(["done", "42", 3]);
    expect(env.api.requests[0].messages[0].content).toContain("variable `context` (");
    expect(env.api.requests[0].tools).toBeUndefined();
    expect(env.api.requests.every((q) => q.messages.every((m: any) => String(m.content).length < 10_000))).toBe(true);
    expect(env.api.requests[1].messages.at(-1).content).toContain("Output:\n");
    expect(env.api.requests[2].messages[0].content).toContain("needle=42");
    expect(r.usage.calls).toBe(4);
    expect(agent.budget.runSpent).toBeCloseTo(r.usage.cost, 12);
  });

  it("runs batched sub-calls and accepts a FINAL: text answer", async () => {
    env.api.queue(
      code("chunks = [context[i:i+10] for i in range(0, len(context), 10)]\nres = llm_query_batch(chunks)\nprint(res)"),
      textReply("a"), textReply("b"), textReply("c"),
      textReply("FINAL: three chunks"),
    );
    const [, r] = await rlm("x".repeat(30));
    expect(r.answer).toBe("three chunks");
    expect(r.usage.calls).toBe(5);
  });

  it("the sandbox blocks files, imports and escapes", async () => {
    env.api.queue(
      code("import os\nprint(os.environ)"),
      code("print(().__class__.__bases__)"),
      code("print(open('/etc/hosts').read())"),
      code("import re\nprint(re.findall('b+', context))"),
      code("FINAL('ok')"),
    );
    const [, r] = await rlm("abbbc");
    const outs = env.api.requests.slice(1, 5).map((q) => q.messages.at(-1).content);
    expect(outs[0]).toContain("module 'os' is not available");
    expect(outs[1].startsWith("Refused")).toBe(true);
    expect(outs[2].startsWith("Refused")).toBe(true);
    expect(outs[3]).toContain("['bbb']");
    expect(r.answer).toBe("ok");
  });

  it("stops at the step limit and at a step timeout", async () => {
    env.api.queue(...[0, 1, 2].map(() => code("print(1)")));
    let [, r] = await rlm("abc", "q", 3);
    expect([r.status, r.answer]).toEqual(["steps", null]);
    env.api.queue(code("while True:\n    pass"));
    [, r] = await rlm("abc", "q", 6, 0.1, 2);
    expect(r.status).toBe("timeout");
  });

  it("stops at its cost limit", async () => {
    env.settings.maxOutputTokens = 100;
    env.api.queue(...Array.from({ length: 5 }, () => code("print(1)", defaultUsage(1000, 600, 50, 0.03))));
    const [, r] = await rlm("abc", "q", 6, 0.05);
    expect(r.status).toBe("budget");
    expect(r.usage.cost).toBeLessThanOrEqual(0.06 + 1e-9);
  });

  it("works as a tool inside the agent", async () => {
    env.settings.rlm = true;
    writeFileSync(join(env.work, "big.log"), "ERROR disk full\n".repeat(3) + "ok\n".repeat(100));
    env.api.queue(
      toolReply([["c1", "rlm_query", { path: "big.log", question: "How many errors?" }]]),
      code("FINAL(context.count('ERROR'))"),
      textReply("There are 3 errors."),
    );
    const [, r] = await runTask(env, "count errors in big.log");
    const msg = env.api.requests[2].messages.at(-1).content;
    expect(msg.startsWith("[rlm_query on")).toBe(true);
    expect(msg.endsWith("\n3")).toBe(true);
    expect(r.finalText).toBe("There are 3 errors.");
  });
});
