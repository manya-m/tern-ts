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
  return { on, bold: c("1"), dim: c("2"), red: c("31"), green: c("32"), yellow: c("33"), blue: c("34"), magenta: c("35"), cyan: c("36") };
}

type Colour = "cyan" | "blue" | "green" | "magenta";
const KIND_COLOUR: Record<string, Colour> = { bash: "cyan", read_file: "blue", write_file: "green", edit_file: "green",
  view_image: "magenta", task: "magenta", rlm_query: "magenta" };
const BAR = "  │ "; // gutter for the details under a tool call
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** The welcome box shown when the interactive mode starts. */
export function welcome(out: Out, model: string, provider: string, cwd: string, extras: string[]): string {
  const c = colors(out);
  const home = process.env.HOME ?? "";
  const where = home && cwd.startsWith(home) ? "~" + cwd.slice(home.length) : cwd;
  const rows: [string, string][] = [[`✦ tern-ts  ${model} via ${provider || "auto"}`,
    `${c.bold(c.cyan("✦ tern-ts"))}  ${c.bold(model)}${c.dim(` via ${provider || "auto"}`)}`], [`  ${where}`, c.dim(`  ${where}`)]];
  if (extras.length) rows.push([`  on: ${extras.join(" · ")}`, c.magenta(`  on: ${extras.join(" · ")}`)]);
  rows.push(["  /help for commands · Ctrl-C stops a turn", c.dim("  /help for commands · Ctrl-C stops a turn")]);
  const width = Math.max(...rows.map(([plain]) => [...plain].length));
  const edge = (s: string) => c.cyan(s);
  return [edge(`╭${"─".repeat(width + 2)}╮`),
    ...rows.map(([plain, styled]) => `${edge("│")} ${styled}${" ".repeat(width - [...plain].length)} ${edge("│")}`),
    edge(`╰${"─".repeat(width + 2)}╯`)].join("\n") + "\n";
}

/**
 * Light markdown for one line of model text: headings, bullets, **bold** and `code`. The markers
 * are always removed; styling is added only on a colour terminal.
 */
export function markdownLine(line: string, out: Out, inFence: boolean): string {
  const c = colors(out);
  if (inFence) return c.cyan(line);
  const inline = (s: string) => s
    .replace(/\*\*([^*]+)\*\*/g, (_m, t) => c.bold(t))
    .replace(/`([^`]+)`/g, (_m, t) => c.cyan(t));
  const h = line.match(/^#{1,6}\s+(.*)$/);
  if (h) return c.bold(c.cyan(inline(h[1])));
  const b = line.match(/^(\s*)[-*]\s+(.*)$/);
  if (b) return `${b[1]}  • ${inline(b[2])}`;
  return inline(line);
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

/** The diff under an edit, in a gutter; file headers are left out (the headline names the file). */
export function renderDiff(lines: string[], out: Out): string {
  const c = colors(out);
  const body = lines.filter((l) => !l.startsWith("+++") && !l.startsWith("---"));
  const shown = body.slice(0, MAX_DIFF_LINES).map((l) => c.dim(BAR) +
    (l.startsWith("@@") ? c.dim(c.cyan(l)) : l.startsWith("+") ? c.green(l) : l.startsWith("-") ? c.red(l) : c.dim(l)));
  if (body.length > shown.length) shown.push(c.dim(`${BAR}… ${body.length - shown.length} more diff lines`));
  return shown.length ? shown.join("\n") + "\n" : "";
}

export function usageLine(u: Usage): string {
  return `${u.promptTokens.toLocaleString("en-US")} in (${u.cachedTokens.toLocaleString("en-US")} cached, ` +
    `${Math.round(u.cacheHitRate * 100)}%) · ${u.completionTokens.toLocaleString("en-US")} out · $${u.cost.toFixed(4)} · ${u.calls} calls`;
}

export function footer(u: Usage, turn?: Usage, seconds?: number): string {
  return "── " + (turn ? `this turn $${turn.cost.toFixed(4)} · ` : "") + (seconds !== undefined ? `${Math.round(seconds)}s · ` : "") +
    `session ${u.promptTokens.toLocaleString("en-US")} in (${Math.round(u.cacheHitRate * 100)}% cached) · ` +
    `${u.completionTokens.toLocaleString("en-US")} out · $${u.cost.toFixed(4)} ──`;
}

function oneLine(s: string, n: number): string {
  const t = s.split(/\s+/).filter(Boolean).join(" ");
  return t.length > n ? t.slice(0, n) + "…" : t;
}

function isFailure(result: string): boolean {
  return result.startsWith("Error:") || result.startsWith("Not approved") || result.slice(-200).includes("[exit code ");
}

/**
 * Interactive display: a spinner while the model thinks, model text with light markdown (one line
 * at a time), plain words first for each tool call with a colour per kind, details in a gutter,
 * red ✗ for failures.
 */
export class TerminalEvents implements Events {
  private line = ""; // model text not yet ended by a newline
  private inFence = false;
  private spin: ReturnType<typeof setInterval> | null = null;

  constructor(public out: Out = process.stdout) {}

  private c() { return colors(this.out); }

  private stopSpinner(): void {
    if (this.spin) {
      clearInterval(this.spin);
      this.spin = null;
      this.out.write("\r\x1b[K");
    }
  }

  private writeLine(line: string): void {
    if (/^\s*```/.test(line)) { this.inFence = !this.inFence; return; }
    this.out.write(markdownLine(line, this.out, this.inFence) + "\n");
  }

  private endStream(): void {
    this.stopSpinner();
    if (this.line) { this.writeLine(this.line); this.line = ""; }
    this.inFence = false;
  }

  callStart(): void {
    this.endStream();
    if (!this.out.isTTY) return;
    const start = Date.now();
    let i = 0;
    const draw = () => this.out.write(`\r\x1b[K${this.c().cyan(SPINNER[i++ % SPINNER.length])} ${this.c().dim(`thinking… ${Math.floor((Date.now() - start) / 1000)}s`)}`);
    draw();
    this.spin = setInterval(draw, 100);
    this.spin.unref?.();
  }

  text(chunk: string): void {
    this.stopSpinner();
    this.line += chunk;
    let nl: number;
    while ((nl = this.line.indexOf("\n")) >= 0) {
      this.writeLine(this.line.slice(0, nl));
      this.line = this.line.slice(nl + 1);
    }
  }

  reasoning(): void {
    /* the spinner already says it is thinking */
  }

  toolStart(call: ToolCall, args: Args | null): void {
    this.endStream();
    const c = this.c();
    const dot = c[KIND_COLOUR[call.name] ?? "cyan"]("●");
    if (args === null) {
      this.out.write(`${dot} ${c.bold(call.name)} ${oneLine(call.arguments, 100)}\n`);
      return;
    }
    this.out.write(`${dot} ${c.bold(headline(call.name, args))}\n`);
    if (call.name === "bash" && args.command) {
      this.out.write(c.dim(`${BAR}$ ${oneLine(String(args.command), 300)}`) + "\n");
      for (const w of risks(String(args.command))) this.out.write(c.bold(c.yellow(`  ⚠ ${w}`)) + "\n");
    } else if (call.name === "edit_file" && "old_string" in args && "new_string" in args) {
      this.out.write(renderDiff(diffLines(String(args.old_string), String(args.new_string), String(args.path ?? "")), this.out));
    } else if (call.name === "write_file" && "content" in args) {
      this.out.write(renderDiff(String(args.content).split("\n").map((l) => "+" + l), this.out));
    }
  }

  toolEnd(_call: ToolCall, result: string): void {
    const lines = result.trim().split("\n");
    const more = lines.length > 1 ? `  (+${lines.length - 1} lines)` : "";
    const c = this.c();
    this.out.write((isFailure(result) ? c.red(`  ✗ ${lines[0].slice(0, 160)}${more}`) : c.dim(`  ⎿ ${lines[0].slice(0, 160)}${more}`)) + "\n");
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
