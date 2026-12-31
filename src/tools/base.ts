/** Tool definition and the shared context tools run in. */

import { posix } from "node:path";
import { shq, type Exec } from "../exec.js";

export const MAX_TOOL_OUTPUT = 2_000_000; // hard cap on raw output; the agent trims what the model sees
const WRITE_CHUNK = 60_000; // base64 bytes per command, under Linux's 128 KiB argument limit

/** An expected failure; its message goes back to the model. */
export class ToolError extends Error {}

export type Args = Record<string, any>;

export class ToolContext {
  backgroundPids: number[] = [];
  signal?: AbortSignal; // set while a turn runs, so Ctrl-C stops commands too

  constructor(public exec: Exec, public cwd: string, public stateDir: string) {}

  resolve(path: string): string {
    if (!path) throw new ToolError("path is empty");
    return posix.normalize(posix.isAbsolute(path) ? path : posix.join(this.cwd, path));
  }

  async sh(command: string, timeout = 60): Promise<[string, number]> {
    const r = await this.exec.run(command, timeout, this.signal);
    if (r.timedOut) throw new ToolError(`command timed out after ${timeout}s`);
    return [r.output, r.exitCode];
  }

  /** Read through the shell (base64), so it works the same on the host and in a container. */
  async readBytes(path: string): Promise<Buffer> {
    const q = shq(path);
    const [out, code] = await this.sh(
      `if [ -d ${q} ]; then echo __TERN_DIR__; elif [ ! -e ${q} ]; then echo __TERN_MISSING__; else base64 < ${q}; fi`);
    if (code !== 0) throw new ToolError(`cannot read ${path}: ${out.trim()}`);
    if (out.startsWith("__TERN_DIR__")) throw new ToolError(`${path} is a directory`);
    if (out.startsWith("__TERN_MISSING__")) throw new ToolError(`${path} does not exist`);
    return Buffer.from(out.replace(/\s+/g, ""), "base64");
  }

  async writeBytes(path: string, data: Buffer): Promise<void> {
    const q = shq(path);
    const encoded = data.toString("base64");
    const [, code] = await this.sh(`mkdir -p "$(dirname ${q})" && : > ${q}`);
    if (code !== 0) throw new ToolError(`cannot write ${path}`);
    for (let i = 0; i < encoded.length; i += WRITE_CHUNK) {
      const [out, c] = await this.sh(`printf %s ${encoded.slice(i, i + WRITE_CHUNK)} | base64 -d >> ${q}`);
      if (c !== 0) throw new ToolError(`cannot write ${path}: ${out.trim()}`);
    }
  }
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, any>;
  run: (args: Args, ctx: ToolContext) => Promise<string>;
  readOnly?: boolean;
}

export function schema(t: Tool): Record<string, any> {
  return { type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } };
}

export function params(required: string[], props: Record<string, any>): Record<string, any> {
  return { type: "object", properties: props, required, additionalProperties: false };
}

export function clip(text: string, limit = MAX_TOOL_OUTPUT): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + `\n... [output truncated, ${text.length - limit} more characters]`;
}
