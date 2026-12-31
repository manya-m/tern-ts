/**
 * The agent driving a real Docker container through DockerExec, with the fake API as the
 * model. Opt-in, like the Python version: TERN_DOCKER_TESTS=1 npx vitest run tests/docker.test.ts
 */

import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerExec } from "../src/exec.js";
import { textReply, toolReply } from "./fakeApi.js";
import { makeAgent, useEnv } from "./helpers.js";
import { tinyPng } from "./png.js";

const enabled = process.env.TERN_DOCKER_TESTS === "1";
const env = useEnv();
const IMAGE = "python:3.12-slim";
let container = "";

describe.skipIf(!enabled)("in a Docker container", () => {
  beforeAll(() => {
    container = execFileSync("docker", ["run", "-d", "--rm", "-w", "/app", IMAGE, "sleep", "600"], { encoding: "utf8" }).trim();
    execFileSync("docker", ["exec", container, "mkdir", "-p", "/app"]);
    execFileSync("docker", ["exec", container, "bash", "-c", `echo ${tinyPng().toString("base64")} | base64 -d > /app/red.png`]);
  }, 120_000);
  afterAll(() => {
    if (container) execFileSync("docker", ["rm", "-f", container]);
  });

  it("runs every tool inside the container, keeping cwd and env", async () => {
    env.settings.finishGate = true;
    env.api.queue(
      toolReply([["c1", "bash", { command: "pwd; uname -s; cat /etc/os-release | head -1", description: "Check where I am" }]]),
      toolReply([["c2", "bash", { command: "echo before; sleep 30", timeout: 2 }]]),
      toolReply([["c3", "bash", { command: "cd /tmp && export X=7" }]]),
      toolReply([["c4", "bash", { command: "pwd; echo $X" }]]),
      toolReply([["c5", "write_file", { path: "/app/answer.txt", content: "42\n" }]]),
      toolReply([["c6", "edit_file", { path: "/app/answer.txt", old_string: "42", new_string: "43" }], ["c7", "read_file", { path: "/app/answer.txt" }]]),
      toolReply([["c8", "view_image", { path: "/app/red.png" }]]),
      textReply("Done."),
      textReply("Wrote 43 to /app/answer.txt."),
    );
    const agent = await makeAgent(env, { exec: new DockerExec(container, "/app"), cwd: "/app", stateDir: "/tmp/tern-state" });
    const r = await agent.run("write the answer");
    expect([r.status, r.finalText, r.usage.calls]).toEqual(["done", "Wrote 43 to /app/answer.txt.", 9]);
    const tools = agent.messages.filter((m) => m.role === "tool").map((m) => m.content);
    expect(tools[0].split("\n").slice(0, 2)).toEqual(["/app", "Linux"]);
    expect(tools[1]).toContain("before");
    expect(tools[1]).toContain("timed out after 2s");
    expect(tools[3].split("\n")).toEqual(["/tmp", "7"]);
    expect(tools[6]).toBe("     1\t43");
    expect(tools[7]).toContain("image/png");
    expect(execFileSync("docker", ["exec", container, "cat", "/app/answer.txt"], { encoding: "utf8" })).toBe("43\n");
    // the system prompt describes the container, not this machine
    const system = agent.messages[0].content;
    expect(system).toContain("working directory: /app");
    expect(system).toContain("os: Linux");
  }, 120_000);
});
