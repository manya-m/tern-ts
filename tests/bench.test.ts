import { spawn, execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { check } from "../src/bench.js";
import { textReply, toolReply } from "./fakeApi.js";
import { useEnv } from "./helpers.js";

const env = useEnv();
const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** A stand-in for the Python adapter's exec bridge: runs commands locally and records them. */
async function bridge(token: string) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403); res.end("bad token"); return; }
      const { command } = JSON.parse(body);
      seen.push(command);
      execFile("bash", ["-c", command], (err, stdout, stderr) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ output: stdout + stderr, exit_code: err ? (err as any).code ?? 1 : 0, timed_out: false }));
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/exec`, seen, close: () => server.close() };
}

describe("benchmark mode", () => {
  it("blocks the benchmark's tests, solutions and sources", () => {
    for (const bad of [{ command: "ls /tests" }, { path: "/solution/solve.sh" }, { command: "curl tbench.ai" }, { command: "git clone laude-institute/x" }]) {
      expect(() => check(bad), JSON.stringify(bad)).toThrow(/blocked in benchmark mode/);
    }
    for (const ok of [{ command: "pytest tests/" }, { path: "/app/tests/test_x.py" }, { command: "ls ./tests" }]) {
      expect(() => check(ok), JSON.stringify(ok)).not.toThrow();
    }
  });

  it("runs every command through the exec bridge and writes the summary and transcript", async () => {
    const b = await bridge("secret-token");
    const task = join(env.tmp, "task.txt"), instr = join(env.tmp, "instr.md");
    writeFileSync(task, "Write 42 to answer.txt");
    writeFileSync(instr, "# Benchmark mode\nNo human is watching.");
    env.api.queue(
      toolReply([["c1", "bash", { command: "ls /tests" }]]),
      toolReply([["c2", "write_file", { path: "answer.txt", content: "42" }]]),
      textReply("Done."), textReply("Checked: answer.txt holds 42."),
    );
    const out = join(env.tmp, "summary.json"), tr = join(env.tmp, "transcript.json"), log = join(env.tmp, "tern.log");
    const code = await new Promise<number>((resolve) => {
      const p = spawn(process.execPath, [CLI, "--task-file", task, "--yes", "--bench", "--cwd", env.work, "--exec-url", b.url,
        "--state-dir", join(env.tmp, "st"), "--instructions-file", instr, "--max-cost", "0.5",
        "--summary", out, "--transcript", tr, "--log", log], {
        env: { PATH: process.env.PATH!, HOME: env.tmp, TERN_HOME: process.env.TERN_HOME!, OPENROUTER_API_KEY: "k",
          TERN_BASE_URL: env.api.url, TERN_EXEC_TOKEN: "secret-token" },
        stdio: "ignore",
      });
      p.on("close", (c) => resolve(c ?? -1));
    });
    b.close();
    expect(code).toBe(0);
    expect(readFileSync(join(env.work, "answer.txt"), "utf8")).toBe("42");
    expect(b.seen.some((c) => c.includes("uname"))).toBe(true); // the environment probe went through the bridge
    expect(b.seen.some((c) => c.includes("ls /tests"))).toBe(false); // blocked before it ran
    const summary = JSON.parse(readFileSync(out, "utf8"));
    expect([summary.agent, summary.status, summary.calls, summary.finish_gate]).toEqual(["tern-ts", "done", 4, true]);
    const transcript = JSON.parse(readFileSync(tr, "utf8"));
    expect(transcript[0].content).toContain("# Benchmark mode");
    expect(transcript.find((m: any) => m.tool_call_id === "c1").content).toMatch(/^Error: blocked in benchmark mode/);
    expect(readFileSync(log, "utf8")).toContain("> write_file");
  });
});
