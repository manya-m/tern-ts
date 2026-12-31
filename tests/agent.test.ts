import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Usage } from "../src/budget.js";
import { spendLog } from "../src/session.js";
import { params, type Tool } from "../src/tools/index.js";
import { defaultUsage, textReply, toolReply } from "./fakeApi.js";
import { makeAgent, runTask, toolMessages, useEnv } from "./helpers.js";

const env = useEnv();

function lengthReply(text = "thinking...") {
  return textReply(text, { finish: "length" });
}

describe("agent loop", () => {
  it("runs tools until the model stops, with an append-only history", async () => {
    env.api.queue(
      toolReply([["c1", "write_file", { path: "hello.py", content: "print('hi')\n" }]]),
      toolReply([["c2", "bash", { command: "python3 hello.py", description: "Run it" }]]),
      textReply("Created hello.py and ran it."),
    );
    const [, r] = await runTask(env);
    expect(r.status).toBe("done");
    expect(r.turns).toBe(3);
    expect(r.finalText).toBe("Created hello.py and ran it.");
    expect(existsSync(join(env.work, "hello.py"))).toBe(true);
    expect(toolMessages(env, 2).at(-1)).toBe("hi");
    const [a, b] = env.api.requests;
    expect(b.messages.slice(0, a.messages.length)).toEqual(a.messages);
    expect(env.api.requests[2].tools).toEqual(a.tools);
  });

  it("sends tool errors back to the model", async () => {
    env.api.queue(
      toolReply([["c1", "read_file", { path: "missing.txt" }], ["c2", "nonexistent_tool", {}],
        ["c3", "edit_file", '{"path": "x", "old_str'], ["c4", "read_file", {}]]),
      textReply("done"),
    );
    const [, r] = await runTask(env);
    expect(r.status).toBe("done");
    const errors = toolMessages(env, 1);
    expect(errors[0]).toMatch(/^Error:.*does not exist/);
    expect(errors[1]).toContain("unknown tool 'nonexistent_tool'");
    expect(errors[2]).toContain("not valid JSON");
    expect(errors[3]).toContain("missing required argument 'path'");
  });

  it("survives a tool that crashes", async () => {
    const boom: Tool = { name: "boom", description: "explodes", parameters: params([], {}), readOnly: true,
      run: async () => { throw new RangeError("kaput"); } };
    const agent = await makeAgent(env);
    agent.addTool(boom);
    env.api.queue(toolReply([["c1", "boom", {}]]), textReply("ok"));
    expect((await agent.run("x")).status).toBe("done");
    expect(toolMessages(env, 1)).toEqual(["Error: RangeError: kaput"]);
  });

  it("runs read-only tools in parallel and keeps their order", async () => {
    const slow: Tool = { name: "slow", description: "sleeps", parameters: params(["n"], { n: { type: "integer" } }), readOnly: true,
      run: async (a) => { await new Promise((r) => setTimeout(r, 500)); return `slow ${a.n}`; } };
    const agent = await makeAgent(env);
    agent.addTool(slow);
    env.api.queue(toolReply([0, 1, 2, 3].map((i) => [`c${i}`, "slow", { n: i }] as [string, string, any])), textReply("ok"));
    const start = Date.now();
    await agent.run("x");
    expect(Date.now() - start).toBeLessThan(1500);
    expect(toolMessages(env, 1)).toEqual(["slow 0", "slow 1", "slow 2", "slow 3"]);
  });

  it("does not run a declined tool, and never asks for read-only ones", async () => {
    const asked: string[] = [];
    env.api.queue(toolReply([["c1", "read_file", { path: "." }], ["c2", "write_file", { path: "x.txt", content: "x" }]]), textReply("ok"));
    await runTask(env, "do it", { approver: async (t) => { asked.push(t.name); return false; } });
    expect(asked).toEqual(["write_file"]);
    expect(existsSync(join(env.work, "x.txt"))).toBe(false);
    expect(toolMessages(env, 1)[1]).toMatch(/^Not approved/);
  });

  it("stops at the run cost cap", async () => {
    env.settings.maxCost = 0.01;
    env.api.queue(...Array.from({ length: 10 }, (_, i) => toolReply([[`c${i}`, "bash", { command: "true" }]], { usage: defaultUsage(1000, 600, 50, 0.004) })));
    const [, r] = await runTask(env);
    expect(r.status).toBe("budget");
    expect(r.error).toContain("run cost cap");
    expect(r.usage.cost).toBeLessThanOrEqual(0.01);
    expect(spendLog().total()).toBeCloseTo(r.usage.cost, 12);
  });

  it("stops at the total budget across runs, before sending anything", async () => {
    env.settings.totalBudget = 0.5;
    spendLog().append("earlier", "m", "p", new Usage(0, 0, 0, 0.499));
    env.api.queue(textReply("never sent"));
    const [, r] = await runTask(env);
    expect(r.status).toBe("budget");
    expect(r.error).toContain("total budget");
    expect(env.api.requests).toEqual([]);
  });

  it("writes the same spend log format as the Python tern", async () => {
    env.api.queue(toolReply([["c1", "bash", { command: "true" }]], { usage: defaultUsage(1000, 0, 10, 0.001) }),
      textReply("ok", { usage: defaultUsage(1500, 1000, 20, 0.0005) }));
    const [, r] = await runTask(env);
    const u = r.usage;
    expect([u.promptTokens, u.cachedTokens, u.completionTokens, u.calls]).toEqual([2500, 1000, 30, 2]);
    expect(u.cost).toBeCloseTo(0.0015, 12);
    expect(u.cacheHitRate).toBeCloseTo(0.4, 12);
    const lines = readFileSync(spendLog().path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.length).toBe(2);
    expect(Object.keys(lines[0]).sort()).toEqual(["cached_tokens", "calls", "completion_tokens", "cost", "model", "prompt_tokens", "provider", "run", "ts"]);
    expect(lines[0].cost).toBe(0.001);
  });

  it("stops at the time limit, clipping bash timeouts", async () => {
    env.settings.timeLimit = 1.5;
    env.api.queue(toolReply([["c1", "bash", { command: "sleep 20", timeout: 600 }]]));
    const start = Date.now();
    const [, r] = await runTask(env);
    expect(r.status).toBe("time");
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it("stops when a model call outlives the time limit", async () => {
    env.settings.timeLimit = 0.5;
    env.api.queue({ ...textReply("too late"), delayMs: 3000 });
    const start = Date.now();
    const [, r] = await runTask(env);
    expect(r.status).toBe("time");
    expect(Date.now() - start).toBeLessThan(2500);
  });

  it("puts the environment and project notes in a stable system prompt", async () => {
    writeFileSync(join(env.work, "AGENTS.md"), "Always use tabs.");
    env.api.queue(textReply("ok"), textReply("ok again"));
    const agent = await makeAgent(env);
    await agent.run("first");
    await agent.run("second");
    const system = env.api.requests[0].messages[0];
    expect(system.role).toBe("system");
    expect(system.content).toContain("You are tern");
    expect(system.content).toContain(`working directory: ${env.work}`);
    expect(system.content).toContain("Always use tabs.");
    expect(system.content).toContain("Give every bash call a `description`");
    expect(env.api.requests[1].messages[0]).toEqual(system);
    expect(env.api.requests[1].messages.map((m: any) => m.role)).toEqual(["system", "user", "assistant", "user"]);
  });

  it("continues after a reply cut off at the output limit", async () => {
    env.api.queue(lengthReply(), textReply("All done."));
    const [, r] = await runTask(env);
    expect([r.status, r.finalText, r.turns]).toEqual(["done", "All done.", 2]);
    const last = env.api.requests[1].messages.at(-1);
    expect(last.role).toBe("user");
    expect(last.content).toContain("cut off");
  });

  it("gives a truncated tool call an error and a note", async () => {
    env.api.queue(toolReply([["c1", "write_file", '{"path": "a.txt", "content": "abc']], { finish: "length" }), textReply("ok"));
    await runTask(env);
    const msgs = env.api.requests[1].messages;
    expect(msgs.at(-2).role).toBe("tool");
    expect(msgs.at(-2).content).toContain("not valid JSON");
    expect(msgs.at(-1).content).toContain("cut off");
  });

  it("gives up after repeated truncation", async () => {
    env.api.queue(...Array.from({ length: 6 }, () => lengthReply()));
    const [, r] = await runTask(env);
    expect(r.turns).toBe(4); // 3 continuations, then stop
  });

  it("can be interrupted mid-command, leaving a valid history", async () => {
    env.api.queue(toolReply([["c1", "bash", { command: "sleep 30" }]]), textReply("next turn works"));
    const agent = await makeAgent(env);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const start = Date.now();
    const r = await agent.run("x", ac.signal);
    expect(r.status).toBe("interrupted");
    expect(Date.now() - start).toBeLessThan(5000);
    const last = agent.messages.at(-1)!;
    expect(last).toEqual({ role: "tool", tool_call_id: "c1", content: "Error: interrupted by the user" });
    expect(agent.transcript.length).toBeGreaterThan(0);
    expect((await agent.run("again")).finalText).toBe("next turn works");
  });
});
