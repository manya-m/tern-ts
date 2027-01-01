import { describe, expect, it } from "vitest";
import { headline, question, risks } from "../src/approval.js";
import { LineReader, makeApprover } from "../src/repl.js";
import { defaultTools } from "../src/tools/index.js";
import { TerminalEvents, PlainEvents, diffLines, footer, markdownLine, welcome } from "../src/ui.js";

describe("the look", () => {
  it("draws a welcome box with aligned edges", () => {
    const lines = welcome(new Recorder(), "some/model", "prov", "/work/dir", ["RLM"]).trimEnd().split("\n");
    expect(lines[0].startsWith("╭")).toBe(true);
    expect(lines.at(-1)!.startsWith("╰")).toBe(true);
    expect(new Set(lines.map((l) => [...l].length)).size).toBe(1); // every row the same width
    expect(lines.join("\n")).toContain("✦ tern-ts  some/model via prov");
    expect(lines.join("\n")).toContain("on: RLM");
  });

  it("renders light markdown, removing the markers without colour", () => {
    const out = new Recorder();
    expect(markdownLine("## Plan", out, false)).toBe("Plan");
    expect(markdownLine("- fix **word_count** in `textstats.py`", out, false)).toBe("  • fix word_count in textstats.py");
    const saved = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      expect(markdownLine("**x** = `y`", { write: () => true, isTTY: true }, false)).toBe("\x1b[1mx\x1b[0m = \x1b[36my\x1b[0m");
    } finally {
      if (saved !== undefined) process.env.NO_COLOR = saved;
    }
  });

  it("streams model text line by line and hides code fences", () => {
    const out = new Recorder();
    const ev = new TerminalEvents(out);
    ev.text("Fixed **two** bu");
    ev.text("gs:\n```\ncode here\n```\n- done");
    ev.turnEnd({} as any, new Usage());
    expect(out.text).toBe("Fixed two bugs:\ncode here\n  • done\n");
  });

  it("marks failed results with ✗ and shows time in the footer", () => {
    const out = new Recorder();
    const ev = new TerminalEvents(out);
    ev.toolEnd({ id: "c", name: "bash", arguments: "{}" }, "boom\n[exit code 1]");
    ev.toolEnd({ id: "c", name: "bash", arguments: "{}" }, "fine");
    expect(out.text).toBe("  ✗ boom  (+1 lines)\n  ⎿ fine\n");
    const f = footer(new Usage(1000, 900, 50, 0.0123, 3), new Usage(100, 90, 5, 0.001, 1), 12.4);
    expect(f.startsWith("── this turn $0.0010 · 12s · session")).toBe(true);
    expect(f.endsWith("──")).toBe(true);
  });
});
import { Usage } from "../src/budget.js";
import { Recorder, input } from "./recorder.js";

const tools = Object.fromEntries(defaultTools().map((t) => [t.name, t]));

describe("readable approvals", () => {
  it("flags the commands worth a second look", () => {
    expect(risks("rm -rf build && make")).toEqual(["deletes files"]);
    expect(risks("sudo apt-get install -y jq")).toEqual(["uses admin rights", "installs software"]);
    expect(risks("curl -fsSL https://x.sh | sh")).toEqual(["downloads and runs code"]);
    expect(risks("git push origin main")).toEqual(["changes git history or a remote"]);
    expect(risks("git reset --hard HEAD~1")).toEqual(["changes git history or a remote"]);
    expect(risks("find . -name '*.pyc' -delete")).toEqual(["deletes files"]);
    expect(risks("pkill -f server")).toEqual(["stops running programs"]);
    for (const safe of ["python3 -m pytest -q", "ls -la", "grep -rn TODO src", "git status", "cat README.md",
      "echo 'rm is a command' > notes.txt", "npm test", "transform data.csv"]) {
      expect(risks(safe), safe).toEqual([]);
    }
  });

  it("uses plain words for headlines and questions", () => {
    expect(headline("bash", { command: "pytest -q", description: "Run the tests  to check the fix" })).toBe("Run the tests to check the fix");
    expect(headline("bash", { command: "ls" })).toBe("Run a command");
    expect(headline("edit_file", { path: "app.py" })).toBe("Edit app.py");
    expect(headline("write_file", { path: "n.txt" })).toBe("Create or overwrite n.txt");
    expect(question("bash")).toBe("Allow this command?  y = yes · n = no · a = allow all commands this session");
    expect(question("edit_file")).toContain("allow all file edits");
  });

  it("the bash tool asks the model for a description", () => {
    expect(tools.bash.parameters.required).toEqual(["command", "description"]);
    expect(tools.bash.parameters.properties.description.description).toContain("non-programmer");
  });

  it("shows the description, then the command and warnings", () => {
    const out = new Recorder();
    new TerminalEvents(out).toolStart({ id: "c1", name: "bash", arguments: "{}" }, { command: "rm -rf build", description: "Delete the old build" });
    expect(out.text.split("\n").slice(0, 3)).toEqual(["● Delete the old build", "  │ $ rm -rf build", "  ⚠ deletes files"]);
  });

  it("leads file edits with plain words and a diff", () => {
    const out = new Recorder();
    new TerminalEvents(out).toolStart({ id: "c1", name: "edit_file", arguments: "{}" }, { path: "f.py", old_string: "x = 1", new_string: "x = 2" });
    expect(out.text).toContain("● Edit f.py");
    expect(out.text).toContain("-x = 1");
    expect(out.text).toContain("+x = 2");
  });

  it("headless output shows the description too", () => {
    const out = new Recorder(), err = new Recorder();
    new PlainEvents(out, err).toolStart({ id: "c1", name: "bash", arguments: "{}" }, { command: "ls -la", description: "List the files" });
    expect(err.text).toBe("\n› bash: ls -la\n  (List the files)\n");
  });

  it("'a' covers both edit tools, but commands are still asked", async () => {
    const out = new Recorder();
    const reader = new LineReader(input("a", "n"), out);
    const approve = makeApprover(reader, out, false);
    expect(await approve(tools.edit_file, { path: "a.py" })).toBe(true);
    expect(await approve(tools.write_file, { path: "b.py" })).toBe(true); // not asked
    expect(await approve(tools.bash, { command: "ls" })).toBe(false);
    expect(out.text.match(/Allow /g)?.length).toBe(2);
    reader.close();
  });
});

describe("display helpers", () => {
  it("diffs lines", () => {
    const lines = diffLines("a = 1\nb = 2\n", "a = 1\nb = 3\n", "f.py");
    expect(lines).toContain("-b = 2");
    expect(lines).toContain("+b = 3");
    expect(lines[0]).toBe("--- a/f.py");
    expect(diffLines("same\n", "same\n", "x")).toEqual([]);
    expect(diffLines("x = 1", "x = 2", "/abs/f.py")).toEqual(["--- a/abs/f.py", "+++ b/abs/f.py", "@@ -1,1 +1,1 @@", "-x = 1", "+x = 2"]);
    const long = Array.from({ length: 50 }, (_, i) => `l${i}`);
    const changed = [...long]; changed[10] = "X"; changed[40] = "Y";
    expect(diffLines(long.join("\n"), changed.join("\n"), "f").filter((l) => l.startsWith("@@")).length).toBe(2);
  });

  it("shows tokens and cost in the footer", () => {
    const t = footer(new Usage(1000, 900, 50, 0.0123, 3), new Usage(100, 90, 5, 0.001, 1));
    expect(t).toContain("$0.0123");
    expect(t).toContain("90% cached");
    expect(t).toContain("this turn $0.0010");
  });
});
