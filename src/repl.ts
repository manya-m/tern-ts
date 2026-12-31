/** The interactive loop: chat with the agent, slash commands, approvals, saved sessions. */

import { createInterface, type Interface } from "node:readline";
import type { Readable } from "node:stream";
import type { Agent, Approver } from "./agent.js";
import { approvalKind, question } from "./approval.js";
import { listSessions, loadSession, Session } from "./sessions.js";
import { spendLog } from "./session.js";
import { colors, footer, welcome, type Out } from "./ui.js";

export const HELP = `Commands:
  /plan [task]      toggle plan mode (read-only: investigate and propose a plan);
                    with a task, turn it on and send the task
  /undo             undo the last turn: restore files changed by edits, drop it from the history
  /compact          summarise older history now to free up context
  /cost             tokens and cost for this session and for all runs
  /model [id]       show or change the model
  /clear            start a new conversation (the old one stays saved)
  /resume [id]      list saved sessions, or continue one
  /exit             quit (Ctrl-D also works)
Anything else is sent to the agent. Ctrl-C stops the agent's current turn.`;

/** Lines from stdin (a terminal or a pipe), shared by the prompt and the approval questions. */
export class LineReader {
  private rl: Interface;
  private queue: string[] = [];
  private waiting: ((line: string | null) => void) | null = null;
  private closed = false;
  onInterrupt: (() => void) | null = null;

  constructor(input: Readable, public out: Out) {
    const tty = !!(input as any).isTTY && !!out.isTTY;
    this.rl = createInterface({ input, output: tty ? (out as any) : undefined, terminal: tty, historySize: 200 });
    this.rl.on("line", (line) => {
      if (this.waiting) { const w = this.waiting; this.waiting = null; w(line); }
      else this.queue.push(line);
    });
    this.rl.on("close", () => {
      this.closed = true;
      if (this.waiting) { const w = this.waiting; this.waiting = null; w(null); }
    });
    this.rl.on("SIGINT", () => {
      if (this.onInterrupt) this.onInterrupt();
      else { this.out.write("\n(press Ctrl-D or type /exit to quit)\n"); if (!this.closed) this.rl.prompt(); }
    });
  }

  /** Show `prompt` and wait for one line; null at end of input. */
  ask(prompt: string): Promise<string | null> {
    if (this.rl.terminal && !this.closed) {
      this.rl.setPrompt(prompt);
      this.rl.prompt();
    } else {
      this.out.write(prompt); // piped input: readline has no output stream, and may already be at EOF
    }
    if (this.queue.length) {
      const line = this.queue.shift()!;
      if (!this.rl.terminal) this.out.write(line + "\n"); // echo piped input so logs read naturally
      return Promise.resolve(line);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiting = (line) => {
        if (line !== null && !this.rl.terminal) this.out.write(line + "\n");
        resolve(line);
      };
    });
  }

  close(): void {
    this.rl.close();
  }
}

export function makeApprover(reader: LineReader, out: Out, auto: boolean): Approver {
  const always = new Set<string>();
  return async (tool) => {
    const kind = approvalKind(tool.name); // one "a" covers both edit tools
    if (auto || always.has(kind)) return true;
    const c = colors(out);
    const answer = ((await reader.ask(`  ${c.bold(c.yellow("?"))} ${c.yellow(question(tool.name))} ${c.bold(c.yellow("›"))} `)) ?? "").trim().toLowerCase();
    if (answer === "a" || answer === "always") { always.add(kind); return true; }
    return answer === "y" || answer === "yes";
  };
}

export class Repl {
  running = true;
  session: Session;
  private current: AbortController | null = null;

  constructor(public agent: Agent, public reader: LineReader, public out: Out) {
    this.session = Object.assign(new Session(), { cwd: agent.ctx.cwd, model: agent.settings.model });
    reader.onInterrupt = () => {
      if (this.current) this.current.abort();
      else { out.write("\n(press Ctrl-D or type /exit to quit)\n"); }
    };
  }

  private print(s: string): void {
    this.out.write(s + "\n");
  }

  async handleCommand(line: string): Promise<void> {
    const [cmd, ...rest] = line.split(" ");
    const arg = rest.join(" ").trim();
    const c = colors(this.out);
    const a = this.agent;
    switch (cmd) {
      case "/exit": case "/quit":
        this.running = false; break;
      case "/help":
        this.print(HELP); break;
      case "/cost": {
        const u = a.usage;
        this.print(`session: ${u.calls} calls · ${u.promptTokens.toLocaleString("en-US")} in (${u.cachedTokens.toLocaleString("en-US")} cached, ` +
          `${Math.round(u.cacheHitRate * 100)}%) · ${u.completionTokens.toLocaleString("en-US")} out · ${c.bold("$" + u.cost.toFixed(4))}`);
        this.print(`all runs: $${spendLog().total().toFixed(4)} of $${a.settings.totalBudget.toFixed(2)} budget`);
        break;
      }
      case "/model":
        if (arg) {
          a.settings.model = arg;
          this.print(`model is now ${c.bold(arg)} (provider ${a.settings.provider || "auto"}); the cache starts fresh with a new model`);
        } else this.print(`model ${c.bold(a.settings.model)} · provider ${a.settings.provider || "auto"}`);
        break;
      case "/plan":
        if (arg) {
          a.planMode = true;
          this.print(`${c.magenta("plan mode on")} ${c.dim("(file edits blocked; /plan again to leave)")}`);
          await this.send(arg);
        } else {
          a.planMode = !a.planMode;
          this.print(a.planMode ? `${c.magenta("plan mode on")} ${c.dim("(file edits blocked; /plan again to leave)")}`
            : `${c.magenta("plan mode off")}: edits allowed again`);
        }
        break;
      case "/undo":
        await this.undo(); break;
      case "/compact": {
        const before = a.messages.length;
        try {
          const done = await a.compact();
          this.print(c.dim(done ? `compacted ${before} → ${a.messages.length} messages` : "nothing to compact yet"));
        } catch (e) {
          this.print(`${c.red("compaction failed:")} ${(e as Error).message}`);
        }
        break;
      }
      case "/clear":
        a.messages = a.messages.slice(0, 1);
        a.checkpoints = [];
        this.session = Object.assign(new Session(), { cwd: a.ctx.cwd, model: a.settings.model });
        this.print(c.dim("started a new conversation"));
        break;
      case "/resume":
        this.resume(arg); break;
      default:
        this.print(`unknown command ${cmd}; try /help`);
    }
  }

  async undo(): Promise<void> {
    const r = await this.agent.undo();
    if (!r) { this.print("nothing to undo"); return; }
    this.print(`undid the last turn: restored ${r.files.length ? r.files.join(", ") : "no files"}` +
      (r.conversation ? "" : "; history was compacted since, so the conversation stays"));
    if (r.shellUsed) this.print(colors(this.out).yellow("that turn also ran shell commands; their effects were not undone"));
    this.session.save(this.agent.messages, this.agent.usage, this.agent.settings.model);
  }

  resume(id: string): void {
    const c = colors(this.out);
    if (!id) {
      const sessions = listSessions().filter((s) => s.messages.length);
      if (!sessions.length) { this.print("no saved sessions"); return; }
      this.print(c.dim("id                      updated       first message"));
      for (const s of sessions) {
        const when = new Date(s.updated * 1000).toLocaleString("en-US", { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
        this.print(`${s.id.padEnd(24)}${when.padEnd(14)}${s.title}`);
      }
      this.print(c.dim("continue one with /resume <id>"));
      return;
    }
    let s: Session;
    try { s = loadSession(id); } catch (e) { this.print((e as Error).message); return; }
    this.agent.messages = [this.agent.messages[0], ...s.messages.filter((m) => m.role !== "system")];
    this.agent.checkpoints = [];
    this.session = s;
    this.print(`resumed ${s.id}: ${s.title} (${s.messages.length} messages)`);
  }

  async send(line: string): Promise<void> {
    const before = this.agent.usage.clone();
    const started = Date.now();
    this.current = new AbortController();
    try {
      const r = await this.agent.run(line, this.current.signal);
      if (r.status === "interrupted") this.print(colors(this.out).yellow("interrupted"));
      else if (r.status !== "done") this.print(`${colors(this.out).yellow("stopped: " + r.status)} ${r.error}`);
    } finally {
      this.current = null;
    }
    this.print(colors(this.out).dim(footer(this.agent.usage, this.agent.usage.minus(before), (Date.now() - started) / 1000)));
    this.session.save(this.agent.messages, this.agent.usage, this.agent.settings.model);
  }

  async loop(): Promise<void> {
    const c = colors(this.out);
    const s = this.agent.settings;
    const extras = ([[s.subagents, "sub-agents"], [s.rlm, "RLM"], [s.reviewGate, "reviewer"], [s.autoApprove, "auto-approve"]] as const)
      .filter(([on]) => on).map(([, name]) => name);
    this.out.write(welcome(this.out, s.model, s.provider, this.agent.ctx.cwd, extras));
    while (this.running) {
      const prompt = this.agent.planMode ? `\n${c.bold(c.magenta("plan ❯"))} ` : `\n${c.bold(c.cyan("❯"))} `;
      const raw = await this.reader.ask(prompt);
      if (raw === null) break;
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith("/")) await this.handleCommand(line);
      else await this.send(line);
    }
  }
}
