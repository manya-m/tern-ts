import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Usage } from "../src/budget.js";
import { spendLog } from "../src/session.js";
import { defaultUsage, textReply, toolReply } from "./fakeApi.js";
import { useEnv } from "./helpers.js";

const env = useEnv();
const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** Run the built tern-ts as a real process (async, so the in-process fake API can answer). */
function tern(args: string[], opts: { stdin?: string; env?: Record<string, string> } = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH!, HOME: env.tmp, TERN_HOME: process.env.TERN_HOME!, OPENROUTER_API_KEY: "test-key",
        TERN_BASE_URL: env.api.url, NO_COLOR: "1", ...opts.env },
    });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code: code ?? -1, out, err }));
    p.stdin.end(opts.stdin ?? "");
  });
}

describe("tern-ts command", () => {
  it("runs a task headless", async () => {
    env.api.queue(toolReply([["c1", "write_file", { path: "out.txt", content: "42" }]]), textReply("I think I'm done."), textReply("Wrote out.txt."));
    const r = await tern(["-p", "write 42 to out.txt", "--cwd", env.work, "--yes", "--max-cost", "0.5", "--time-limit", "60",
      "--model", "x/y", "--provider", "deepseek"]);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(env.work, "out.txt"), "utf8")).toBe("42");
    expect(r.out).toContain("Wrote out.txt.");
    expect(r.err).toContain("› write_file: out.txt");
    expect(r.err).toContain("[done]");
    expect(r.err).toContain("$0.0003");
    expect(env.api.requests[0].model).toBe("x/y");
    expect(env.api.requests[0].provider.order).toEqual(["deepseek"]);
    expect(env.api.requests[2].messages.at(-1).content).toContain("Before you finish");
  });

  it("defaults to the lean agent", async () => {
    env.api.queue(textReply("Done."), textReply("Checked."));
    expect((await tern(["-p", "x", "--cwd", env.work, "--max-cost", "0.5"])).code).toBe(0);
    expect(env.api.requests[0].tools.map((t: any) => t.function.name)).toEqual(["read_file", "write_file", "edit_file", "bash", "view_image"]);
    expect(env.api.requests.length).toBe(2);
  });

  it("adds sub-agents, RLM and the reviewer with flags", async () => {
    env.api.queue(textReply("Done."), textReply("NO PROBLEMS FOUND"), textReply("Final."));
    const r = await tern(["-p", "x", "--cwd", env.work, "--max-cost", "0.5", "--subagents", "--rlm", "--review"]);
    expect(r.code).toBe(0);
    const tools = env.api.requests[0].tools.map((t: any) => t.function.name);
    expect(tools).toContain("task");
    expect(tools).toContain("rlm_query");
    expect(env.api.requests[1].messages[0].content).toContain("You are a sub-agent (verifier)");
    expect(env.api.requests[2].messages.at(-1).content).toContain("an independent reviewer");
    expect(r.err).toContain("[review] [verifier sub-agent finished: done");
  });

  it("refuses writes headless without --yes", async () => {
    env.api.queue(toolReply([["c1", "write_file", { path: "out.txt", content: "42" }]]), textReply("ok"));
    expect((await tern(["-p", "x", "--cwd", env.work, "--no-finish-gate"])).code).toBe(0);
    expect(existsSync(join(env.work, "out.txt"))).toBe(false);
  });

  it("reads the model from the environment", async () => {
    env.api.queue(textReply("ok"));
    await tern(["-p", "x", "--cwd", env.work, "--no-finish-gate", "--reasoning", "low"], { env: { TERN_MODEL: "env/model", TERN_PROVIDER: "" } });
    expect(env.api.requests[0].model).toBe("env/model");
    expect(env.api.requests[0].provider).toBeUndefined();
    expect(env.api.requests[0].reasoning).toEqual({ effort: "low" });
  });

  it("exits with code 2 at the budget", async () => {
    env.api.queue(...Array.from({ length: 5 }, (_, i) => toolReply([[`c${i}`, "bash", { command: "true" }]], { usage: defaultUsage(1000, 600, 50, 0.02) })));
    expect((await tern(["-p", "x", "--cwd", env.work, "--yes", "--max-cost", "0.05", "--no-finish-gate"])).code).toBe(2);
  });

  it("explains a missing key, bad flags and prints the spend", async () => {
    const r = await tern(["-p", "x"], { env: { OPENROUTER_API_KEY: "" } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("OPENROUTER_API_KEY is not set");
    const bad = await tern(["--max-cost", "lots"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("--max-cost needs a number");
    spendLog().append("r", "m", "p", new Usage(0, 0, 0, 1.25));
    expect((await tern(["--spend"])).out).toContain("$1.2500");
  });

  it("drives the interactive mode through stdin", async () => {
    env.api.queue(textReply("Hello from tern."));
    const r = await tern(["--cwd", env.work], { stdin: "/help\nhi there\n/cost\n/exit\n" });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("/model [id]");
    expect(r.out).toContain("Hello from tern.");
    expect(r.out).toContain("session: 1 calls");
    expect(spendLog().total()).toBeGreaterThan(0);
  });

  it("asks for approval interactively in plain words", async () => {
    env.api.queue(toolReply([["c1", "bash", { command: "rm -f secret.txt; echo hi > secret.txt", description: "Create secret.txt" }]]), textReply("ok"));
    const r = await tern(["--cwd", env.work], { stdin: "make secret.txt\nn\n/exit\n" });
    expect(r.out).toContain("● Create secret.txt");
    expect(r.out).toContain("⚠ deletes files");
    expect(r.out).toContain("Allow this command?  y = yes · n = no · a = allow all commands this session");
    expect(existsSync(join(env.work, "secret.txt"))).toBe(false);
    expect(env.api.requests[1].messages.at(-1).content).toMatch(/^Not approved/);
  });

  it("saves the session and resumes it", async () => {
    env.api.queue(textReply("noted"), textReply("You told me about secret.txt."));
    const first = await tern(["--cwd", env.work], { stdin: "remember secret.txt\n/exit\n" });
    expect(first.code).toBe(0);
    const id = readdirIds()[0];
    const second = await tern(["--cwd", env.work, "--resume", id], { stdin: "what did I mention?\n/exit\n" });
    expect(second.out).toContain(`resumed ${id}`);
    expect(env.api.requests[1].messages.slice(1).map((m: any) => m.content)).toEqual(["remember secret.txt", "noted", "what did I mention?"]);
  });
});

import { readdirSync } from "node:fs";
function readdirIds(): string[] {
  return readdirSync(join(process.env.TERN_HOME!, "sessions-ts")).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
}
