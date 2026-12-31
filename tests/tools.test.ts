import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultTools, schema, ToolError } from "../src/tools/index.js";
import { killBackground } from "../src/tools/shell.js";
import { useEnv } from "./helpers.js";

const env = useEnv();
const TOOLS = Object.fromEntries(defaultTools().map((t) => [t.name, t]));
const call = (name: string, args: Record<string, any>) => TOOLS[name].run(args, env.ctx);

describe("tools", () => {
  it("has a stable lean tool set with read-only flags", () => {
    expect(defaultTools().map((t) => t.name)).toEqual(["read_file", "write_file", "edit_file", "bash"]);
    expect(defaultTools().filter((t) => t.readOnly).map((t) => t.name)).toEqual(["read_file"]);
    expect(JSON.stringify(schema(defaultTools()[0]))).toBe(JSON.stringify(schema(defaultTools()[0])));
  });

  it("read_file numbers lines and pages", async () => {
    writeFileSync(join(env.work, "f.txt"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`).join(""));
    const out = await call("read_file", { path: "f.txt", offset: 3, limit: 2 });
    expect(out.split("\n").slice(0, 2)).toEqual(["     3\tline 3", "     4\tline 4"]);
    expect(out).toContain("showing lines 3-4 of 10");
  });

  it("read_file reports missing, binary and directory paths", async () => {
    writeFileSync(join(env.work, "bin"), Buffer.from([0, 1, 2]));
    await expect(call("read_file", { path: "nope.txt" })).rejects.toThrow(/does not exist/);
    await expect(call("read_file", { path: "bin" })).rejects.toThrow(/binary/);
    await expect(call("read_file", { path: "." })).rejects.toThrow(/directory/);
    await expect(call("read_file", { path: "" })).rejects.toThrow(ToolError);
  });

  it("write_file creates folders and handles large, odd content", async () => {
    const content = "quote ' \" $HOME `x` \\ ünïcødé\n".repeat(8000); // ~280 KB: several write chunks
    await call("write_file", { path: "deep/er/f.txt", content });
    expect(readFileSync(join(env.work, "deep/er/f.txt"), "utf8")).toBe(content);
  });

  it("edit_file requires an exact, unique match", async () => {
    const f = join(env.work, "a.py");
    writeFileSync(f, "x = 1\ny = 1\nx = 1\n");
    await expect(call("edit_file", { path: "a.py", old_string: "x = 1", new_string: "x = 2" })).rejects.toThrow(/occurs 2 times/);
    await expect(call("edit_file", { path: "a.py", old_string: "z = 1", new_string: "z = 2" })).rejects.toThrow(/not found/);
    await expect(call("edit_file", { path: "a.py", old_string: "", new_string: "z" })).rejects.toThrow(/empty/);
    expect(await call("edit_file", { path: "a.py", old_string: "y = 1", new_string: "y = 2" })).toContain("line 2");
    expect(readFileSync(f, "utf8")).toBe("x = 1\ny = 2\nx = 1\n");
  });

  it("edit_file keeps $ patterns literally", async () => {
    writeFileSync(join(env.work, "s.js"), "const a = 1;\n");
    await call("edit_file", { path: "s.js", old_string: "const a = 1;", new_string: "const a = `$&$1`;" });
    expect(readFileSync(join(env.work, "s.js"), "utf8")).toBe("const a = `$&$1`;\n");
  });

  it("bash keeps cwd and exported variables between calls", async () => {
    await call("bash", { command: "mkdir -p sub && cd sub && export TERN_T=42 && FOO_LOCAL=1" });
    const [pwd, value] = (await call("bash", { command: "pwd; echo $TERN_T" })).split("\n");
    expect(pwd.endsWith("/work/sub")).toBe(true);
    expect(value).toBe("42");
    expect(env.ctx.cwd.endsWith("/sub")).toBe(true);
    await call("write_file", { path: "here.txt", content: "x" });
    expect(existsSync(join(env.work, "sub/here.txt"))).toBe(true);
  });

  it("bash reports the exit code and survives exit", async () => {
    const out = await call("bash", { command: "cd /tmp; echo out; echo err >&2; exit 7" });
    expect(out).toContain("out");
    expect(out).toContain("err");
    expect(out).toContain("[exit code 7]");
    expect(["/tmp", "/private/tmp"]).toContain(env.ctx.cwd);
  });

  it("bash kills a command at its timeout", async () => {
    const start = Date.now();
    const out = await call("bash", { command: "echo started; sleep 30", timeout: 1 });
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(out).toContain("started");
    expect(out).toContain("timed out after 1s");
  });

  it("bash runs background jobs and cleans them up", async () => {
    const out = await call("bash", { command: "echo begin; sleep 0.3; echo end > done.txt", run_in_background: true });
    expect(out).toContain("Started background job 1");
    await new Promise((r) => setTimeout(r, 1500));
    expect(readFileSync(join(env.work, "done.txt"), "utf8").trim()).toBe("end");
    const log = out.split("Output goes to ")[1].split(";")[0];
    expect(readFileSync(log, "utf8").trim()).toBe("begin");
    await killBackground(env.ctx);
    expect(env.ctx.backgroundPids).toEqual([]);
  });

  it("bash refuses an empty command", async () => {
    mkdirSync(env.ctx.stateDir, { recursive: true });
    await expect(call("bash", { command: "  " })).rejects.toThrow(/empty/);
  });
});
