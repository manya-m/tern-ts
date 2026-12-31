/** Terminal display: streamed text, readable tool calls, coloured diffs, usage lines. No dependencies. */

import type { Events } from "./agent.js";
import { headline, risks } from "./approval.js";
import type { Usage } from "./budget.js";
import type { Completion, ToolCall } from "./llm.js";
import type { Args } from "./tools/index.js";

const MAX_DIFF_LINES = 60;

export interface Out {
  write(s: string): unknown;
  isTTY?: boolean;
}

export function colors(out: Out) {
  const on = !!out.isTTY && !process.env.NO_COLOR;
  const c = (code: string) => (s: string) => (on ? `\x1b[${code}m${s}\x1b[0m` : s);
  return { bold: c("1"), dim: c("2"), red: c("31"), green: c("32"), yellow: c("33"), magenta: c("35"), cyan: c("36") };
}

/** Line diff (LCS) rendered as a unified diff with `context` lines around each change. */
export function diffLines(oldText: string, newText: string, path: string, context = 2): string[] {
  const a = oldText.split("\n"), b = newText.split("\n");
  if (a.length * b.length > 4_000_000) return [`--- a/${path}`, `+++ b/${path}`, "(file too large to diff)"];
  const dp: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const ops: { t: " " | "-" | "+"; s: string; ai: number; bi: number }[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) ops.push({ t: " ", s: a[i], ai: i++, bi: j++ });
    else if (i < a.length && (j === b.length || dp[i + 1][j] >= dp[i][j + 1])) ops.push({ t: "-", s: a[i], ai: i++, bi: j }); // removals first
    else ops.push({ t: "+", s: b[j], ai: i, bi: j++ });
  }
  const changed = ops.map((o, k) => (o.t !== " " ? k : -1)).filter((k) => k >= 0);
  if (!changed.length) return [];
  const p = path.replace(/^\/+/, "");
  const out = [`--- a/${p}`, `+++ b/${p}`];
  let k = 0;
  while (k < changed.length) {
    let start = Math.max(changed[k] - context, 0), end = Math.min(changed[k] + context, ops.length - 1);
    while (k + 1 < changed.length && changed[k + 1] - context <= end + 1) end = Math.min(changed[++k] + context, ops.length - 1);
    k++;
    const hunk = ops.slice(start, end + 1);
    const aLen = hunk.filter((o) => o.t !== "+").length, bLen = hunk.filter((o) => o.t !== "-").length;
    out.push(`@@ -${ops[start].ai + 1},${aLen} +${ops[start].bi + 1},${bLen} @@`);
    for (const o of hunk) out.push(o.t + o.s);
  }
  return out;
}

export function renderDiff(lines: string[], out: Out): string {
  const c = colors(out);
  const shown = lines.slice(0, MAX_DIFF_LINES).map((l) =>
    l.startsWith("+++") || l.startsWith("---") ? c.bold(l)
      : l.startsWith("@@") ? c.cyan(l) : l.startsWith("+") ? c.green(l) : l.startsWith("-") ? c.red(l) : c.dim(l));
  if (lines.length > shown.length) shown.push(c.dim(`… ${lines.length - shown.length} more diff lines`));
  return shown.join("\n") + "\n";
}

export function usageLine(u: Usage): string {
  return `${u.promptTokens.toLocaleString("en-US")} in (${u.cachedTokens.toLocaleString("en-US")} cached, ` +
    `${Math.round(u.cacheHitRate * 100)}%) · ${u.completionTokens.toLocaleString("en-US")} out · $${u.cost.toFixed(4)} · ${u.calls} calls`;
}

export function footer(u: Usage, turn?: Usage): string {
  return (turn ? `this turn $${turn.cost.toFixed(4)} · ` : "") +
    `session ${u.promptTokens.toLocaleString("en-US")} in (${Math.round(u.cacheHitRate * 100)}% cached) · ` +
    `${u.completionTokens.toLocaleString("en-US")} out · $${u.cost.toFixed(4)}`;
}

function oneLine(s: string, n: number): string {
  const t = s.split(/\s+/).filter(Boolean).join(" ");
  return t.length > n ? t.slice(0, n) + "…" : t;
}

function isFailure(result: string): boolean {
  return result.startsWith("Error:") || result.startsWith("Not approved") || result.slice(-200).includes("[exit code ");
}

/** Interactive display: plain words first, raw command dimmed, warnings, diffs for edits. */
export class TerminalEvents implements Events {
  private midText = false;
  private thinking = false;

  constructor(public out: Out = process.stdout) {}

  private c() { return colors(this.out); }

  private endStream(): void {
    if (this.thinking) { this.out.write(this.out.isTTY ? "\r\x1b[K" : "\n"); this.thinking = false; }
    if (this.midText) { this.out.write("\n"); this.midText = false; }
  }

  text(chunk: string): void {
    if (this.thinking) { this.out.write(this.out.isTTY ? "\r\x1b[K" : "\n"); this.thinking = false; }
    this.out.write(chunk);
    this.midText = !chunk.endsWith("\n");
  }

  reasoning(): void {
    if (!this.thinking && !this.midText) { this.out.write(this.c().dim("thinking…")); this.thinking = true; }
  }

  toolStart(call: ToolCall, args: Args | null): void {
    this.endStream();
    const c = this.c();
    if (args === null) {
      this.out.write(`${c.cyan("●")} ${c.bold(call.name)} ${oneLine(call.arguments, 100)}\n`);
      return;
    }
    this.out.write(`${c.cyan("●")} ${c.bold(headline(call.name, args))}\n`);
    if (call.name === "bash" && args.command) {
      this.out.write(c.dim(`    $ ${oneLine(String(args.command), 300)}`) + "\n");
      for (const w of risks(String(args.command))) this.out.write(c.yellow(`    ⚠ ${w}`) + "\n");
    } else if (call.name === "edit_file" && "old_string" in args && "new_string" in args) {
      this.out.write(renderDiff(diffLines(String(args.old_string), String(args.new_string), String(args.path ?? "")), this.out));
    } else if (call.name === "write_file" && "content" in args) {
      const lines = String(args.content).split("\n").map((l) => "+" + l);
      this.out.write(renderDiff([`+++ b/${args.path ?? ""}`, ...lines], this.out));
    }
  }

  toolEnd(call: ToolCall, result: string): void {
    const lines = result.trim().split("\n");
    const more = lines.length > 1 ? `  (+${lines.length - 1} lines)` : "";
    const text = `  ⎿ ${lines[0].slice(0, 160)}${more}`;
    this.out.write((isFailure(result) ? this.c().red(text) : this.c().dim(text)) + "\n");
  }

  turnEnd(_c: Completion, _total: Usage): void {
    this.endStream();
  }
}

/** Headless display: model text on stdout, tool activity on stderr. */
export class PlainEvents implements Events {
  constructor(public out: Out = process.stdout, public err: Out = process.stderr) {}

  text(chunk: string): void {
    this.out.write(chunk);
  }

  toolStart(call: ToolCall, args: Args | null): void {
    let detail: string;
    if (args === null) detail = call.arguments.slice(0, 120);
    else {
      const key = ["command", "path", "pattern"].find((k) => k in args);
      detail = oneLine(key ? String(args[key]) : JSON.stringify(args), 120);
    }
    let line = `\n› ${call.name}: ${detail}`;
    if (call.name === "bash" && args?.description) line += `\n  (${headline("bash", args)})`;
    this.err.write(line + "\n");
  }

  toolEnd(_call: ToolCall, result: string): void {
    const first = result.trim() ? result.trim().split("\n")[0].slice(0, 150) : "";
    const n = result.split("\n").length;
    this.err.write(`  ${first}${n > 1 ? ` (+${n - 1} lines)` : ""}\n`);
  }

  turnEnd(c: Completion): void {
    if (c.content && !c.content.endsWith("\n")) this.out.write("\n");
  }
}
