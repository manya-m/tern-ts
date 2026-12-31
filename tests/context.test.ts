import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SUMMARY_HEADER, SUMMARY_REQUEST, recentStart, trimToolOutput } from "../src/context.js";
import { defaultUsage, textReply, toolReply } from "./fakeApi.js";
import { runTask, useEnv } from "./helpers.js";

const env = useEnv();
const msgs = (...roles: string[]) => roles.map((role) => ({ role, content: "x".repeat(10) }));

describe("context", () => {
  it("leaves short output untouched", async () => {
    expect(await trimToolOutput("hello", env.ctx, "bash", 1)).toBe("hello");
  });

  it("keeps the head and tail of long output and saves the full text", async () => {
    const text = Array.from({ length: 5000 }, (_, i) => `line ${i}\n`).join("");
    const out = await trimToolOutput(text, env.ctx, "bash", 7);
    expect(out.length).toBeLessThan(9000);
    expect(out.startsWith("line 0\n")).toBe(true);
    expect(out.trimEnd().endsWith("line 4999")).toBe(true);
    const path = out.split("saved at ")[1].split(";")[0];
    expect(path.endsWith("/outputs/7.txt")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("trims read_file output without saving", async () => {
    const out = await trimToolOutput("x".repeat(20_000), env.ctx, "read_file", 3);
    expect(out).toContain("offset and limit");
    expect(existsSync(join(env.tmp, "state", "outputs"))).toBe(false);
  });

  it("never splits tool results from their call", () => {
    const m = msgs("system", "user", "assistant", "tool", "tool", "assistant", "tool", "assistant", "tool");
    const start = recentStart(m, 2, 1);
    expect(m[start].role).toBe("assistant");
    expect(start).toBe(7);
    expect(recentStart(m, 2, 10_000)).toBe(2);
    expect(recentStart(msgs("system", "user", "tool"), 2, 1)).toBe(3);
  });

  it("trims long tool output inside the agent", async () => {
    env.api.queue(toolReply([["c1", "bash", { command: "seq 1 20000" }]]), textReply("ok"));
    await runTask(env);
    const sent = env.api.requests[1].messages.at(-1).content;
    expect(sent.length).toBeLessThan(9000);
    expect(sent.startsWith("1\n")).toBe(true);
    expect(sent.trimEnd().endsWith("20000")).toBe(true);
    expect(sent).toContain("characters omitted");
  });

  it("compacts with the real implementation when history is long", async () => {
    env.settings.compactAtTokens = 5000;
    const filler = "y".repeat(30_000);
    env.api.queue(
      toolReply([["c1", "bash", { command: `echo ${filler}` }]], { usage: defaultUsage(1000) }),
      toolReply([["c2", "bash", { command: `echo ${filler}` }]], { usage: defaultUsage(1000) }),
      toolReply([["c3", "bash", { command: `echo ${filler}` }]], { usage: defaultUsage(6000) }),
      textReply("SUMMARY."),
      textReply("Finished."),
    );
    const [agent, r] = await runTask(env, "the original request");
    expect([r.status, r.finalText, agent.compactions]).toEqual(["done", "Finished.", 1]);
    const req = env.api.requests;
    // the summary request is the previous history plus one message, with the same tools: a cache hit
    expect(req[3].tool_choice).toBe("none");
    expect(req[3].tools).toEqual(req[2].tools);
    expect(req[3].messages.slice(0, req[2].messages.length)).toEqual(req[2].messages);
    expect(req[3].messages.at(-1)).toEqual({ role: "user", content: SUMMARY_REQUEST });
    const after = req[4].messages;
    expect(after[0]).toEqual(req[0].messages[0]); // system prompt byte-identical
    expect(after[1]).toEqual({ role: "user", content: "the original request" });
    expect(after[2]).toEqual({ role: "user", content: SUMMARY_HEADER + "SUMMARY." });
    // the most recent call and its result survive word for word; older ones are gone
    expect(after[3].tool_calls[0].id).toBe("c3");
    expect(after[4].tool_call_id).toBe("c3");
    expect(after.length).toBe(5);
    expect(agent.transcript.some((m) => JSON.stringify(m).includes('"c1"'))).toBe(true);
    expect(r.usage.calls).toBe(5);
  });

  it("keeps the prompt prefix stable across calls", async () => {
    env.api.queue(...[0, 1, 2].map((i) => toolReply([[`c${i}`, "bash", { command: `echo ${i}` }]])), textReply("ok"));
    await runTask(env);
    const req = env.api.requests;
    for (let i = 1; i < req.length; i++) {
      expect(JSON.stringify(req[i].messages.slice(0, req[i - 1].messages.length))).toBe(JSON.stringify(req[i - 1].messages));
      expect(JSON.stringify(req[i].tools)).toBe(JSON.stringify(req[i - 1].tools));
    }
    expect(req.every((r) => r.tool_choice === undefined)).toBe(true);
  });
});
