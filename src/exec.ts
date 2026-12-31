/**
 * Where commands run. Every tool is built on `Exec.run`, so pointing the agent at a
 * container only means swapping the Exec implementation.
 */

import { spawn } from "node:child_process";

export interface ExecResult {
  output: string; // stdout and stderr, interleaved
  exitCode: number;
  timedOut: boolean;
}

export interface Exec {
  run(command: string, timeout: number, signal?: AbortSignal): Promise<ExecResult>;
}

/** Runs each command in a fresh `bash -c` on this machine. */
export class LocalExec implements Exec {
  constructor(public cwd: string = process.cwd()) {}

  run(command: string, timeout: number, signal?: AbortSignal): Promise<ExecResult> {
    return new Promise((resolve) => {
      // detached: its own process group, so a timeout or Ctrl-C kills its children too
      const proc = spawn("bash", ["-c", command], { cwd: this.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      proc.stdout.on("data", (b: Buffer) => chunks.push(b));
      proc.stderr.on("data", (b: Buffer) => chunks.push(b));
      let timedOut = false;
      let settled = false;
      const kill = () => {
        try { process.kill(-proc.pid!, "SIGKILL"); } catch { /* already gone */ }
      };
      const timer = setTimeout(() => { timedOut = true; kill(); }, timeout * 1000);
      const onAbort = () => kill();
      signal?.addEventListener("abort", onAbort, { once: true });
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ output: Buffer.concat(chunks).toString("utf8"), exitCode: timedOut ? -1 : (code ?? -1), timedOut });
      };
      // "exit", not "close": a background child may keep the pipes open long after bash exits
      proc.on("exit", (code) => setTimeout(() => finish(code), 50));
      proc.on("error", (e) => { chunks.push(Buffer.from(String(e))); finish(127); });
    });
  }
}

/** Runs each command in a running container with `docker exec`. */
export class DockerExec implements Exec {
  constructor(public container: string, public workdir: string) {}

  async run(command: string, timeout: number, signal?: AbortSignal): Promise<ExecResult> {
    const t = Math.max(1, Math.ceil(timeout));
    const args = ["docker", "exec", "-w", this.workdir, this.container, "timeout", "-k", "5", String(t),
      "bash", "-c", `exec 2>&1\n${command}`];
    const start = Date.now();
    const result = await new LocalExec().run(args.map(shq).join(" "), timeout + 20, signal);
    if ((result.exitCode === 124 || result.exitCode === 137) && (Date.now() - start) / 1000 >= t - 1) {
      result.timedOut = true;
    }
    return result;
  }
}

/**
 * Sends each command to an exec bridge over HTTP (benchmark mode). The Python Harbor adapter runs
 * the bridge and executes the command inside the task container, so tern-ts needs no Docker access
 * and the API key never enters the container.
 */
export class BridgeExec implements Exec {
  constructor(public url: string, public token: string) {}

  async run(command: string, timeout: number, signal?: AbortSignal): Promise<ExecResult> {
    const resp = await fetch(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ command, timeout }),
      signal,
    });
    if (!resp.ok) throw new Error(`exec bridge: HTTP ${resp.status} ${await resp.text()}`);
    const r = await resp.json();
    return { output: String(r.output ?? ""), exitCode: Number(r.exit_code ?? -1), timedOut: !!r.timed_out };
  }
}

/** Quote one argument for a POSIX shell. */
export function shq(s: string): string {
  if (s !== "" && /^[A-Za-z0-9_\-.,/:=@%+]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, `'"'"'`) + "'";
}
