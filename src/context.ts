/**
 * Keeping the context small without breaking the prompt cache.
 *
 * 1. Long tool output is trimmed to its head and tail before it enters the history; the
 *    full text is saved to a file the agent can read or grep.
 * 2. Only when a call's context reaches the compaction threshold (150k tokens) is old
 *    history replaced by a summary. The system prompt, the original request and the most
 *    recent messages are kept word for word.
 */

import type { Message } from "./llm.js";
import type { ToolContext } from "./tools/index.js";

export const TRIM_LIMIT = 10_000;
const TRIM_HEAD = 4_000;
const TRIM_TAIL = 4_000;
const MAX_SAVED = 2_000_000;
export const KEEP_RECENT_CHARS = 60_000;
export const KEEP_RECENT_CHARS_MANUAL = 8_000; // /compact: the user asked, so keep only the latest exchange or so

export const SUMMARY_REQUEST = `Your context is nearly full, so the older part of this conversation is \
about to be replaced by a summary that you write now. Do not call any tools. Write notes for \
yourself to continue from, covering:
- the task's exact requirements: every path, file name, output format and constraint
- key facts you discovered: file locations, commands that work, versions, values, error messages
- what is done, and how each part was verified
- what failed, so you don't repeat it
- what remains, and your next steps
Be specific and complete; use exact names. Stay under 1500 words.`;

export const SUMMARY_HEADER = "[Summary of earlier work in this session, written by you before the older messages were removed]\n\n";

/** Return `result`, or its head and tail with a pointer to the full text. */
export async function trimToolOutput(result: string, ctx: ToolContext, toolName: string, n: number, rlm = false): Promise<string> {
  if (result.length <= TRIM_LIMIT) return result;
  const omitted = result.length - TRIM_HEAD - TRIM_TAIL;
  let where: string;
  if (toolName === "read_file") {
    where = "Read the omitted part with read_file using offset and limit.";
  } else {
    const path = `${ctx.stateDir}/outputs/${n}.txt`;
    try {
      await ctx.writeBytes(path, Buffer.from(result.slice(0, MAX_SAVED), "utf8"));
      where = `The full output (${result.length} characters) is saved at ${path}; use read_file with offset/limit or grep on it.`;
      if (rlm) {
        where += ` To get an answer that needs the whole text (counts, patterns, what went wrong), call rlm_query with path=${path} and your question.`;
      }
    } catch (e) {
      where = `(Saving the full output failed: ${(e as Error).message}.)`;
    }
  }
  return `${result.slice(0, TRIM_HEAD)}\n\n[... ${omitted} characters omitted. ${where}]\n\n${result.slice(-TRIM_TAIL)}`;
}

/**
 * Index where the verbatim recent tail begins. The tail starts at an assistant message,
 * so a tool result is never separated from its call. Returns messages.length if nothing can be cut.
 */
export function recentStart(messages: Message[], firstKept: number, keepChars = KEEP_RECENT_CHARS): number {
  let size = 0;
  let start = messages.length;
  for (let i = messages.length - 1; i >= firstKept; i--) {
    size += JSON.stringify(messages[i]).length;
    if (messages[i].role === "assistant") {
      if (size > keepChars && start < messages.length) break;
      start = i;
    }
  }
  return start;
}

/** Head (system prompt + original request) + summary + recent tail. */
export function compacted(messages: Message[], nHead: number, start: number, summary: string): Message[] {
  return [...messages.slice(0, nHead), { role: "user", content: SUMMARY_HEADER + summary }, ...messages.slice(start)];
}
