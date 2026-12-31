/**
 * Messages the agent loop adds on its own: wrap-up warning, loop warning, finish gate.
 * They are appended as user messages, so the history stays append-only (cache-friendly).
 */

export const WRAP_UP_AT = 0.8; // fraction of the time limit (or cost cap) that triggers the wrap-up note
export const LOOP_REPEATS = 3;

export const FINISH_GATE = `Before you finish, check your work once, carefully:
1. Re-read the original task and list every requirement: each file or directory it names, each \
output format, value, command or behaviour it asks for, and any constraint.
2. Check each item with your tools: confirm paths exist with the exact names, inspect file \
contents and formats, run the code or tests, and compare the actual output with what was asked.
3. Fix anything missing or wrong, and clean up temporary changes that could get in the way.
When every item is verified, reply with a short final answer and no tool calls.`;

export function wrapUpNote(kind: string, used: string, left: string): string {
  return `Note: ${used} of the ${kind} is used (${left} left). Stop exploring new approaches now. ` +
    "Finish the most promising solution, make sure every required output exists in the exact " +
    "place and format the task asks for, verify it, and then stop.";
}

export function loopNote(tool: string, args: unknown): string {
  return `Note: you have now run the same failing ${tool} call ${LOOP_REPEATS} times (${JSON.stringify(args).slice(0, 200)}). ` +
    "Repeating it will not help. Work out why it fails, then try a different approach.";
}

export function failed(result: string): boolean {
  const tail = result.slice(-300);
  return result.startsWith("Error:") || tail.includes("[exit code ") || tail.includes("[timed out after");
}

/** Counts identical failing tool calls; reports once when one reaches LOOP_REPEATS. */
export class LoopDetector {
  failures = new Map<string, number>();

  record(tool: string, rawArgs: string, result: string): string | null {
    if (!failed(result)) return null;
    const key = tool + "\0" + rawArgs.trim();
    const n = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, n);
    if (n !== LOOP_REPEATS) return null;
    let args: unknown;
    try { args = JSON.parse(rawArgs); } catch { args = { arguments: rawArgs.slice(0, 200) }; }
    return loopNote(tool, args && typeof args === "object" && !Array.isArray(args) ? args : {});
  }
}
