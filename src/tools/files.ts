/** read_file, write_file and edit_file. */

import { ToolError, params, type Args, type Tool, type ToolContext } from "./base.js";

const MAX_LINE = 2000;

function decode(data: Buffer, path: string): string {
  if (data.subarray(0, 8192).includes(0)) {
    throw new ToolError(`${path} looks like a binary file (${data.length} bytes); inspect it with bash`);
  }
  return data.toString("utf8");
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function count(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

async function readFile(args: Args, ctx: ToolContext): Promise<string> {
  const path = ctx.resolve(args.path);
  const offset = Math.max(Number(args.offset) || 1, 1);
  const limit = Math.max(Number(args.limit) || 2000, 1);
  const lines = splitLines(decode(await ctx.readBytes(path), path));
  if (!lines.length) return `${path} is empty`;
  const chunk = lines.slice(offset - 1, offset - 1 + limit);
  if (!chunk.length) throw new ToolError(`offset ${offset} is past the end of ${path} (${lines.length} lines)`);
  let body = chunk.map((line, i) => {
    const shown = line.length > MAX_LINE ? line.slice(0, MAX_LINE) + " [line truncated]" : line;
    return `${String(offset + i).padStart(6)}\t${shown}`;
  }).join("\n");
  const end = offset + chunk.length - 1;
  if (end < lines.length) body += `\n[showing lines ${offset}-${end} of ${lines.length}; use offset to read more]`;
  return body;
}

async function writeFile(args: Args, ctx: ToolContext): Promise<string> {
  const path = ctx.resolve(args.path);
  const data = Buffer.from(String(args.content), "utf8");
  await ctx.writeBytes(path, data);
  return `Wrote ${data.length} bytes to ${path}`;
}

async function editFile(args: Args, ctx: ToolContext): Promise<string> {
  const path = ctx.resolve(args.path);
  const oldS = String(args.old_string ?? ""), newS = String(args.new_string ?? "");
  if (!oldS) throw new ToolError("old_string is empty; use write_file to create a file");
  if (oldS === newS) throw new ToolError("old_string and new_string are identical");
  const text = decode(await ctx.readBytes(path), path);
  const n = count(text, oldS);
  if (n === 0) {
    throw new ToolError(`old_string not found in ${path}. Read the file and copy the text exactly, including whitespace.`);
  }
  if (n > 1) throw new ToolError(`old_string occurs ${n} times in ${path}; include more surrounding lines so it is unique`);
  const at = text.indexOf(oldS);
  await ctx.writeBytes(path, Buffer.from(text.slice(0, at) + newS + text.slice(at + oldS.length), "utf8"));
  const line = count(text.slice(0, at), "\n") + 1;
  return `Edited ${path} at line ${line} (-${count(oldS, "\n") + 1} +${count(newS, "\n") + 1} lines)`;
}

export const FILE_TOOLS: Tool[] = [
  {
    name: "read_file",
    description: "Read a text file. Returns numbered lines. Use offset/limit for large files.",
    parameters: params(["path"], {
      path: { type: "string", description: "File path, absolute or relative to the shell's cwd" },
      offset: { type: "integer", description: "First line to read, from 1" },
      limit: { type: "integer", description: "Number of lines (default 2000)" },
    }),
    run: readFile,
    readOnly: true,
  },
  {
    name: "write_file",
    description: "Create or overwrite a file with the given content. Parent directories are created.",
    parameters: params(["path", "content"], { path: { type: "string" }, content: { type: "string" } }),
    run: writeFile,
  },
  {
    name: "edit_file",
    description: "Replace one exact, unique occurrence of old_string with new_string in a file. " +
      "old_string must match the file byte for byte, including indentation.",
    parameters: params(["path", "old_string", "new_string"],
      { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }),
    run: editFile,
  },
];
