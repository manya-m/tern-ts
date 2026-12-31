import { describe, expect, it } from "vitest";
import { FINISH_GATE, LoopDetector, failed } from "../src/nudges.js";
import { defaultUsage, textReply, toolReply } from "./fakeApi.js";
import { runTask, useEnv } from "./helpers.js";

const env = useEnv();

describe("loop detection, wrap-up and finish gate", () => {
  it("classifies failures", () => {
    expect(failed("Error: boom")).toBe(true);
    expect(failed("make: *** [all] Error 2\n[exit code 2]")).toBe(true);
    expect(failed("partial\n[timed out after 5s and was killed.]")).toBe(true);
    expect(failed("all good")).toBe(false);
  });

  it("warns once, on the third identical failure", () => {
    const d = new LoopDetector();
    const args = '{"command": "make"}';
    expect(d.record("bash", args, "[exit code 2]")).toBeNull();
    expect(d.record("bash", args, "ok")).toBeNull();
    expect(d.record("bash", '{"command": "make all"}', "[exit code 2]")).toBeNull();
    expect(d.record("bash", args, "[exit code 2]")).toBeNull();
    expect(d.record("bash", args, "[exit code 2]")).toContain("same failing bash call 3 times");
    expect(d.record("bash", args, "[exit code 2]")).toBeNull();
  });

  it("tells the model after a repeated failing action", async () => {
    env.api.queue(...[0, 1, 2].map((i) => toolReply([[`c${i}`, "bash", { command: "false" }]])), textReply("ok"));
    await runTask(env);
    const last = env.api.requests[3].messages.at(-1);
    expect(last.role).toBe("user");
    expect(last.content).toContain("same failing bash call 3 times");
    expect(env.api.requests[2].messages.slice(2).filter((m: any) => m.role === "user")).toEqual([]);
  });

  it("sends one wrap-up note at 80% of the cost cap", async () => {
    env.settings.maxCost = 0.1;
    env.settings.maxOutputTokens = 100;
    env.api.queue(...[0, 1, 2].map((i) => toolReply([[`c${i}`, "bash", { command: "true" }]], { usage: defaultUsage(1000, 600, 50, 0.03) })), textReply("ok"));
    await runTask(env);
    const notes = new Set(env.api.requests.flatMap((r) => r.messages.filter((m: any) => m.role === "user").map((m: any) => m.content)));
    const wrap = [...notes].filter((n: any) => n.includes("cost budget")) as string[];
    expect(wrap.length).toBe(1);
    expect(wrap[0]).toContain("$0.09");
    expect(env.api.requests[2].messages.at(-1).role).toBe("tool");
  });

  it("sends a wrap-up note at 80% of the time limit", async () => {
    env.settings.timeLimit = 2;
    env.api.queue(toolReply([["c1", "bash", { command: "sleep 1.7" }]]), textReply("ok"));
    await runTask(env);
    expect(env.api.requests[1].messages.at(-1).content).toContain("time limit");
  });

  it("finish gate asks for exactly one check", async () => {
    env.settings.finishGate = true;
    env.api.queue(textReply("Done!"), toolReply([["c1", "bash", { command: "ls" }]]), textReply("Verified."));
    const [agent, r] = await runTask(env);
    expect([r.finalText, r.turns, agent.gateFired]).toEqual(["Verified.", 3, true]);
    expect(env.api.requests[1].messages.at(-1)).toEqual({ role: "user", content: FINISH_GATE });
    expect(env.api.requests[2].messages.filter((m: any) => m.content === FINISH_GATE).length).toBe(1);
  });

  it("finish gate is off by default", async () => {
    env.api.queue(textReply("Done!"));
    const [agent, r] = await runTask(env);
    expect(r.turns).toBe(1);
    expect(agent.gateFired).toBe(false);
  });
});
