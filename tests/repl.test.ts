import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Usage } from "../src/budget.js";
import { LineReader, Repl } from "../src/repl.js";
import { listSessions, loadSession, Session } from "../src/sessions.js";
import { TerminalEvents } from "../src/ui.js";
import { textReply, toolReply } from "./fakeApi.js";
import { makeAgent, useEnv } from "./helpers.js";
import { Recorder, input } from "./recorder.js";

const env = useEnv();

async function repl() {
  const out = new Recorder();
  const agent = await makeAgent(env, { events: new TerminalEvents(out) });
  return { r: new Repl(agent, new LineReader(input(), out), out), out };
}

describe("sessions and REPL", () => {
  it("saves, loads and lists sessions", () => {
    const s = Object.assign(new Session(), { cwd: "/w" });
    const msgs = [{ role: "system", content: "sys" }, { role: "user", content: "fix   the\nbug please" }];
    s.save(msgs, new Usage(10, 5, 2, 0.01, 1), "m/x");
    const loaded = loadSession(s.id);
    expect(loaded.messages).toEqual(msgs);
    expect(loaded.title).toBe("fix the bug please");
    expect(loaded.model).toBe("m/x");
    expect(loaded.usage.cost).toBe(0.01);
    expect(listSessions().map((x) => x.id)).toEqual([s.id]);
  });

  it("a turn shows the diff and footer and saves the session", async () => {
    writeFileSync(join(env.work, "f.py"), "x = 1\n");
    env.api.queue(toolReply([["c1", "edit_file", { path: "f.py", old_string: "x = 1", new_string: "x = 2" }]]), textReply("Changed x to 2."));
    const { r, out } = await repl();
    await r.send("set x to 2");
    await r.handleCommand("/cost");
    expect(readFileSync(join(env.work, "f.py"), "utf8")).toBe("x = 2\n");
    expect(out.text).toContain("● Edit f.py");
    expect(out.text).toContain("-x = 1");
    expect(out.text).toContain("Changed x to 2.");
    expect(out.text).toContain("this turn $0.0002");
    expect(out.text).toContain("session: 2 calls");
    const saved = loadSession(r.session.id);
    expect(saved.title).toBe("set x to 2");
    expect(saved.messages.at(-1)!.content).toBe("Changed x to 2.");
  });

  it("handles /model, /clear, /resume, /help and unknown commands", async () => {
    env.api.queue(textReply("first answer"), textReply("second answer"));
    const { r, out } = await repl();
    await r.send("first question");
    const firstId = r.session.id;
    await r.handleCommand("/model other/model");
    expect(r.agent.settings.model).toBe("other/model");
    await r.handleCommand("/clear");
    expect(r.agent.messages.length).toBe(1);
    expect(r.session.id).not.toBe(firstId);
    await r.handleCommand("/resume");
    await r.handleCommand(`/resume ${firstId}`);
    expect(r.agent.messages.slice(1).map((m) => m.content)).toEqual(["first question", "first answer"]);
    await r.send("follow-up");
    await r.handleCommand("/help");
    await r.handleCommand("/bogus");
    expect(env.api.requests[1].model).toBe("other/model");
    expect(env.api.requests[1].messages.slice(1).map((m: any) => m.content)).toEqual(["first question", "first answer", "follow-up"]);
    for (const s of ["first question", "resumed", "/resume [id]", "unknown command"]) expect(out.text).toContain(s);
  });

  it("plan mode blocks edits and marks the request", async () => {
    writeFileSync(join(env.work, "f.py"), "x = 1\n");
    env.api.queue(toolReply([["c1", "edit_file", { path: "f.py", old_string: "x = 1", new_string: "x = 2" }]]),
      textReply("Plan: 1. change x."), textReply("ok"));
    const { r, out } = await repl();
    await r.handleCommand("/plan make x 2");
    expect(r.agent.planMode).toBe(true);
    await r.handleCommand("/plan");
    expect(r.agent.planMode).toBe(false);
    await r.send("go ahead");
    expect(readFileSync(join(env.work, "f.py"), "utf8")).toBe("x = 1\n");
    const first = env.api.requests[0].messages.at(-1).content;
    expect(first.startsWith("[Plan mode is on")).toBe(true);
    expect(first.endsWith("make x 2")).toBe(true);
    expect(env.api.requests[1].messages.at(-1).content).toContain("plan mode is on, so file edits are blocked");
    expect(env.api.requests[2].messages.at(-1).content).toBe("go ahead");
    expect(out.text).toContain("plan mode on");
    expect(out.text).toContain("plan mode off");
  });

  it("/undo restores files and the conversation", async () => {
    writeFileSync(join(env.work, "f.py"), "x = 1\n");
    env.api.queue(textReply("hello"),
      toolReply([["c1", "edit_file", { path: "f.py", old_string: "x = 1", new_string: "x = 2" }], ["c2", "write_file", { path: "new.txt", content: "made" }]]),
      toolReply([["c3", "bash", { command: "true" }]]), textReply("done"));
    const { r, out } = await repl();
    r.agent.undoEnabled = true;
    await r.send("hi");
    const n = r.agent.messages.length;
    await r.send("change things");
    expect(readFileSync(join(env.work, "f.py"), "utf8")).toBe("x = 2\n");
    expect(existsSync(join(env.work, "new.txt"))).toBe(true);
    await r.handleCommand("/undo");
    expect(r.agent.messages.length).toBe(n);
    await r.handleCommand("/undo");
    await r.handleCommand("/undo");
    expect(readFileSync(join(env.work, "f.py"), "utf8")).toBe("x = 1\n");
    expect(existsSync(join(env.work, "new.txt"))).toBe(false);
    expect(out.text).toContain("restored");
    expect(out.text).toContain("new.txt");
    expect(out.text).toContain("ran shell commands; their effects were not undone");
    expect(out.text).toContain("nothing to undo");
  });

  it("/compact summarises older history", async () => {
    const filler = "z".repeat(40_000);
    env.api.queue(textReply("one " + filler), textReply("two " + filler), textReply("SUMMARY: we said hi twice"));
    const { r, out } = await repl();
    await r.handleCommand("/compact");
    await r.send("first");
    await r.send("second");
    await r.handleCommand("/compact");
    expect(out.text).toContain("nothing to compact yet");
    expect(out.text).toMatch(/compacted 5 → \d+ messages/);
    expect(env.api.requests.at(-1)!.tool_choice).toBe("none");
    expect(r.agent.messages.some((m) => String(m.content).includes("we said hi twice"))).toBe(true);
  });

  it("closing open tool calls repairs the history", async () => {
    const { r } = await repl();
    r.agent.messages.push({ role: "assistant", content: null, tool_calls: [
      { id: "a", type: "function", function: { name: "bash", arguments: "{}" } },
      { id: "b", type: "function", function: { name: "bash", arguments: "{}" } }] });
    r.agent.messages.push({ role: "tool", tool_call_id: "a", content: "done" });
    r.agent.closeOpenToolCalls("interrupted by the user");
    expect(r.agent.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "b", content: "Error: interrupted by the user" });
  });
});
