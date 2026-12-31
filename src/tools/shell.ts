/**
 * The bash tool.
 *
 * Each call runs in a fresh shell, but the working directory and exported environment
 * are saved on exit and restored on the next call, so `cd`, `export` and
 * `source venv/bin/activate` persist. It needs nothing but bash, so it works the same on
 * the host and inside a container.
 */

import { shq } from "../exec.js";
import { ToolError, clip, params, type Args, type Tool, type ToolContext } from "./base.js";

export const DEFAULT_TIMEOUT = 120;
export const MAX_TIMEOUT = 600;
const CWD_MARK = "__TERN_CWD__";

function restore(ctx: ToolContext): string {
  const env = shq(`${ctx.stateDir}/env.sh`);
  return `cd ${shq(ctx.cwd)} 2>/dev/null || cd ~\n[ -f ${env} ] && . ${env} >/dev/null 2>&1\n`;
}

async function bash(args: Args, ctx: ToolContext): Promise<string> {
  const command = String(args.command ?? "");
  if (!command.trim()) throw new ToolError("command is empty");
  if (args.run_in_background) return background(command, ctx);
  const timeout = Math.min(Number(args.timeout) || DEFAULT_TIMEOUT, MAX_TIMEOUT);
  const env = shq(`${ctx.stateDir}/env.sh`);
  const save = `__tern_save() { __tern_ec=$?; export -p > ${env}; printf "\\n${CWD_MARK}%s\\n" "$PWD"; exit $__tern_ec; }`;
  const script = `mkdir -p ${shq(ctx.stateDir)}\n${restore(ctx)}${save}\ntrap __tern_save EXIT\n${command}\n`;
  const r = await ctx.exec.run(script, timeout, ctx.signal);
  let output = r.output;
  const m = output.match(new RegExp(`\\n?${CWD_MARK}(.*)\\n?$`));
  if (m) {
    ctx.cwd = m[1].trim() || ctx.cwd;
    output = output.slice(0, m.index);
  }
  output = output.trimEnd();
  if (ctx.signal?.aborted) return clip(output) + "\n[stopped: interrupted by the user]";
  if (r.timedOut) {
    return clip(output) + `\n[timed out after ${timeout}s and was killed. For long-running commands use run_in_background or a larger timeout.]`;
  }
  const footer = r.exitCode !== 0 ? `\n[exit code ${r.exitCode}]` : "";
  return (clip(output) || "(no output)") + footer;
}

async function background(command: string, ctx: ToolContext): Promise<string> {
  const n = ctx.backgroundPids.length + 1;
  const log = `${ctx.stateDir}/job${n}.log`;
  const script = `mkdir -p ${shq(ctx.stateDir)}\nnohup bash -c ${shq(restore(ctx) + command)} > ${shq(log)} 2>&1 < /dev/null &\necho $!`;
  const [out] = await ctx.sh(script, 30);
  const pid = Number(out.trim().split("\n").pop());
  if (!Number.isInteger(pid) || pid <= 0) throw new ToolError(`could not start background job: ${out.trim()}`);
  ctx.backgroundPids.push(pid);
  return `Started background job ${n} (pid ${pid}). Output goes to ${log}; check it with \`tail ${log}\` and stop it with \`kill ${pid}\`.`;
}

export async function killBackground(ctx: ToolContext): Promise<void> {
  if (!ctx.backgroundPids.length) return;
  await ctx.exec.run(`kill ${ctx.backgroundPids.join(" ")} 2>/dev/null; true`, 10);
  ctx.backgroundPids.length = 0;
}

export const SHELL_TOOLS: Tool[] = [
  {
    name: "bash",
    description: `Run a bash command. The working directory and exported variables persist between calls. ` +
      `Default timeout ${DEFAULT_TIMEOUT}s, max ${MAX_TIMEOUT}s. Use run_in_background for servers and other ` +
      `long-running processes; it returns a pid and a log file. Avoid interactive commands: stdin is closed.`,
    parameters: params(["command", "description"], {
      command: { type: "string" },
      description: {
        type: "string",
        description: "One short sentence, in plain words a non-programmer understands, saying what this command " +
          "does and why (e.g. 'Run the tests to check the fix'). The user sees it when approving.",
      },
      timeout: { type: "number", description: `Seconds (default ${DEFAULT_TIMEOUT}, max ${MAX_TIMEOUT})` },
      run_in_background: { type: "boolean" },
    }),
    run: bash,
  },
];
