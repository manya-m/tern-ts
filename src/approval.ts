/**
 * Plain-language approval prompts: what a tool call will do, and what to watch out for.
 *
 * The model gives every bash call a one-sentence `description` for a non-programmer; the
 * raw command is still shown underneath. `risks` flags the commands worth a second look.
 */

import type { Args } from "./tools/index.js";

const B = String.raw`(^|[\s;&|(])`; // start of a command word
const RISKS: [RegExp, string][] = [
  [new RegExp(String.raw`${B}(rm|rmdir|shred|unlink)\s|find\b[^|;&]*\s-delete\b|git\s+clean\b`, "i"), "deletes files"],
  [new RegExp(String.raw`${B}(sudo|su|doas)\s`, "i"), "uses admin rights"],
  [/(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z)?sh\b|(curl|wget)\b[^|;&]*\|\s*python/i, "downloads and runs code"],
  [/git\s+push\b|git\s+reset\s+--hard|git\s+rebase\b|git\s+checkout\s+--\s/i, "changes git history or a remote"],
  [new RegExp(String.raw`${B}(pip3?|npm|pnpm|yarn|apt(-get)?|brew|cargo|gem)\s+(install|add|i)\b`, "i"), "installs software"],
  [new RegExp(String.raw`${B}(kill|pkill|killall)\s`, "i"), "stops running programs"],
  [new RegExp(String.raw`${B}(chmod|chown)\s+-R\b|${B}mkfs|${B}dd\s`, "i"), "changes permissions or disks"],
];

/** Warnings for a shell command, most serious first, without duplicates. */
export function risks(command: string): string[] {
  const found: string[] = [];
  for (const [pattern, warning] of RISKS) {
    if (pattern.test(command) && !found.includes(warning)) found.push(warning);
  }
  return found;
}

/** One line saying what the call will do, in plain words. */
export function headline(tool: string, args: Args | null | undefined): string {
  const a = args ?? {};
  if (tool === "bash") return String(a.description ?? "").split(/\s+/).filter(Boolean).join(" ") || "Run a command";
  const path = a.path ?? "";
  const lines: Record<string, string> = {
    write_file: `Create or overwrite ${path}`,
    edit_file: `Edit ${path}`,
    read_file: `Read ${path}`,
    view_image: `Look at the image ${path}`,
    task: `Start a sub-agent: ${a.description || "side job"}`,
    rlm_query: `Search ${path} with code`,
  };
  return lines[tool] ?? `Use ${tool}`;
}

/** Which approvals one "a" (always) answer covers: both edit tools count as one kind. */
export function approvalKind(tool: string): string {
  return tool === "write_file" || tool === "edit_file" ? "edits" : tool;
}

/** The approval question, with what each answer means. */
export function question(tool: string): string {
  const kind = tool === "bash" ? "commands" : approvalKind(tool) === "edits" ? "file edits" : `${tool} calls`;
  const what = tool === "bash" ? "this command" : approvalKind(tool) === "edits" ? "this change" : "this";
  return `Allow ${what}?  y = yes · n = no · a = allow all ${kind} this session`;
}
