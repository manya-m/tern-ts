export * from "./base.js";
import { FILE_TOOLS } from "./files.js";
import { SHELL_TOOLS } from "./shell.js";
import type { Tool } from "./base.js";

/** The lean default: read_file, write_file, edit_file and bash (view_image is added by the agent). */
export function defaultTools(): Tool[] {
  return [...FILE_TOOLS, ...SHELL_TOOLS];
}
