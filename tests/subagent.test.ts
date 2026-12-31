import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PRICES } from "../src/config.js";
import { FINISH_GATE } from "../src/nudges.js";
import { spendLog } from "../src/session.js";
import { REVIEW } from "../src/subagent.js";
import { defaultUsage, textReply, toolReply } from "./fakeApi.js";
import { makeAgent, runTask, useEnv } from "./helpers.js";

const env = useEnv();
const toolNames = (req: any) => req.tools.map((t: any) => t.function.name);

describe("sub-agents (--subagents)", () => {
  it("adds the task tool only when enabled", async () => {
    env.api.queue(textReply("ok"));
    await runTask(env);
    expect(toolNames(env.api.requests[0])).not.toContain("task");
  });

  it("a sub-agent reads, then reports only its final text", async () => {
    env.settings.subagents = true;
    writeFileSync(join(env.work, "config.ini"), "port = 8123\n");
    env.api.queue(
      toolReply([["p1", "task", { description: "sub job", prompt: "Find the configured port." }]]),
      toolReply([["s1", "read_file", { path: "config.ini" }]]),
      textReply("The port is 8123 (config.ini line 1)."),
      textReply("Port is 8123."),
    );
    const [agent, r] = await runTask(env);
    expect([r.finalText, agent.subagentRuns]).toEqual(["Port is 8123.", 1]);
    const [parent, child] = env.api.requests;
    expect(toolNames(child)).toEqual(toolNames(parent).filter((n: string) => n !== "task")); // no nested sub-agents
    expect(child.messages[0]).toEqual(parent.messages[0]); // the same system prompt
    expect(child.messages.slice(1)).toEqual([{ role: "user", content: "Find the configured port." }]); // fresh history
    expect(env.api.requests[3].messages.at(-1).content).toBe("The port is 8123 (config.ini line 1).");
    expect(env.api.requests[3].messages.every((m: any) => !String(m.content).includes("port = 8123"))).toBe(true);
    expect(r.usage.calls).toBe(4);
    expect(r.usage.cost).toBeCloseTo(0.0004, 12);
    expect(spendLog().total()).toBeCloseTo(0.0004, 12);
  });

  it("a sub-agent auto-approves inside an approved task, but cannot spawn", async () => {
    env.settings.subagents = true;
    const asked: string[] = [];
    env.api.queue(
      toolReply([["p1", "task", { description: "write a file", prompt: "Create out.txt with hi." }]]),
      toolReply([["s1", "write_file", { path: "out.txt", content: "hi" }]]),
      textReply("Created out.txt containing hi."),
      textReply("ok"),
    );
    const [agent] = await runTask(env, "delegate it", { approver: async (t) => { asked.push(t.name); return t.name === "task"; } });
    expect(readFileSync(join(env.work, "out.txt"), "utf8")).toBe("hi");
    expect(asked).toEqual(["task"]);
    const child = toolNames(env.api.requests[1]);
    expect(child).toContain("write_file");
    expect(child).toContain("bash");
    expect(child).not.toContain("task");
    const task = agent.tools.find((t) => t.name === "task")!;
    expect(task.readOnly).toBeFalsy();
    expect(task.parameters.required).toEqual(["description", "prompt"]);
  });

  it("caps a sub-agent's cost and still gets a report", async () => {
    env.settings.subagents = true;
    env.settings.maxCost = 0.5;
    env.settings.maxOutputTokens = 100;
    const pricey = defaultUsage(1000, 600, 50, 0.02);
    env.api.queue(
      toolReply([["p1", "task", { description: "sub job", prompt: "look around", max_cost: 0.03 }]]),
      ...[0, 1].map((i) => toolReply([[`s${i}`, "bash", { command: "ls" }]], { usage: pricey })),
      textReply("partial: found 3 files"),
      textReply("parent done"),
    );
    const [agent, r] = await runTask(env);
    expect(env.api.requests.length).toBe(5);
    expect(env.api.requests[3].tool_choice).toBe("none");
    const report = env.api.requests[4].messages.find((m: any) => m.tool_call_id === "p1").content;
    expect(report.split("]")[0]).toContain("budget");
    expect(report).toContain("sub-agent cost cap $0.03");
    expect(report).toContain("partial: found 3 files");
    expect(agent.budget.runSpent).toBeLessThanOrEqual(0.5);
    expect(r.status).toBe("done");
  });

  it("reports bad task calls back to the model", async () => {
    env.settings.subagents = true;
    env.api.queue(toolReply([["p1", "task", { description: "sub job", prompt: " " }]]),
      toolReply([["p2", "task", { description: "  ", prompt: "x" }]]),
      toolReply([["p3", "task", { prompt: "x" }]]), textReply("ok"));
    await runTask(env);
    expect(env.api.requests[1].messages.at(-1).content).toContain("prompt is empty");
    expect(env.api.requests[2].messages.at(-1).content).toContain("description is empty");
    expect(env.api.requests[3].messages.at(-1).content).toContain("missing required argument 'description'");
  });

  it("can run sub-agents on a cheaper model", async () => {
    PRICES["cheap/model|"] = { input: 0.01, output: 0.02, cachedInput: 0.001 };
    env.settings.subagents = true;
    env.settings.subModel = "cheap/model";
    env.api.queue(toolReply([["p1", "task", { description: "sub job", prompt: "x" }]]), textReply("report"), textReply("ok"));
    await runTask(env);
    expect(env.api.requests[0].model).toBe(env.settings.model);
    expect(env.api.requests[1].model).toBe("cheap/model");
    expect(env.api.requests[1].provider).toBeUndefined();
  });

  it("adds prompt rules and the RLM hint only when enabled", async () => {
    env.settings.subagents = true;
    env.settings.rlm = true;
    env.api.queue(toolReply([["c1", "bash", { command: "seq 1 20000" }]]), textReply("ok"));
    await runTask(env);
    const system = env.api.requests[0].messages[0].content;
    expect(system).toContain("# Sub-agents");
    expect(system).toContain("# Large files and outputs");
    expect(env.api.requests[1].messages.at(-1).content).toContain("call rlm_query with path=");
  });

  it("has no extra rules or hints by default", async () => {
    env.api.queue(toolReply([["c1", "bash", { command: "seq 1 20000" }]]), textReply("ok"));
    await runTask(env);
    expect(env.api.requests[0].messages[0].content).not.toContain("# Sub-agents");
    expect(env.api.requests[1].messages.at(-1).content).not.toContain("rlm_query");
  });
});

describe("review gate (--review)", () => {
  it("runs a verifier and passes its report back", async () => {
    Object.assign(env.settings, { reviewGate: true, finishGate: true, maxCost: 0.5 });
    env.api.queue(
      textReply("Done: wrote out.txt."),
      toolReply([["v1", "bash", { command: "ls" }]]),
      textReply("1. out.txt does not exist (ls shows nothing)."),
      toolReply([["p1", "write_file", { path: "out.txt", content: "x" }]]),
      textReply("Fixed: out.txt now exists."),
    );
    const [agent, r] = await runTask(env, "Create out.txt.");
    expect([r.status, r.finalText]).toEqual(["done", "Fixed: out.txt now exists."]);
    const verifier = env.api.requests[1];
    expect(toolNames(verifier)).toEqual(["read_file", "bash", "view_image"]);
    expect(verifier.messages[0].content).toContain("You are a sub-agent (verifier)");
    expect(verifier.messages[1].content).toContain("Create out.txt.");
    expect(verifier.messages[1].content).toContain("Done: wrote out.txt.");
    const note = env.api.requests[3].messages.at(-1).content;
    expect(note.startsWith("Before you finish: an independent reviewer")).toBe(true);
    expect(note).toContain("[verifier sub-agent finished: done, 2 steps");
    expect(note).toContain("out.txt does not exist");
    expect(agent.subagentRuns).toBe(1);
    expect(existsSync(join(env.work, "out.txt"))).toBe(true);
    expect(REVIEW.maxCost).toBe(0.08);
  });

  it("falls back to the self-check when the reviewer gives nothing", async () => {
    env.settings.finishGate = true;
    const agent = await makeAgent(env);
    agent.reviewer = async () => null;
    env.api.queue(textReply("done"), textReply("really done"));
    await agent.run("task");
    expect(env.api.requests[1].messages.at(-1).content).toBe(FINISH_GATE);
  });

  it("a reviewer cut off by its step limit still reports", async () => {
    Object.assign(env.settings, { reviewGate: true, finishGate: true, maxCost: 0.5 });
    env.api.queue(
      textReply("Done."),
      ...[0, 1, 2].map((i) => toolReply([[`v${i}`, "bash", { command: "ls" }]])),
      textReply("1. Could not confirm the output format (ran out of steps)."),
      textReply("Checked; final."),
    );
    const old = REVIEW.steps;
    REVIEW.steps = 3;
    try {
      const [agent] = await runTask(env, "Do the thing.");
      expect(env.api.requests[4].tool_choice).toBe("none");
      expect(env.api.requests[4].messages.at(-1).content).toContain("reached your step, time or cost limit");
      const note = env.api.requests[5].messages.at(-1).content;
      expect(note).toContain("max_turns");
      expect(note).toContain("Could not confirm the output format");
      expect(agent.reviewOutcome.startsWith("[verifier sub-agent finished: max_turns, 3 steps")).toBe(true);
    } finally {
      REVIEW.steps = old;
    }
  });

  it("keeps the parent's approval rules", async () => {
    Object.assign(env.settings, { reviewGate: true, finishGate: true, maxCost: 0.5 });
    env.api.queue(textReply("Done."), toolReply([["v1", "bash", { command: "touch reviewer_was_here" }]]),
      textReply("1. Could not run checks."), textReply("Final."));
    await runTask(env, "task", { approver: async () => false });
    expect(existsSync(join(env.work, "reviewer_was_here"))).toBe(false);
    expect(env.api.requests[2].messages.at(-1).content).toContain("Not approved");
  });
});
