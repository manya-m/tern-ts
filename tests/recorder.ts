import { PassThrough } from "node:stream";

/** An output stream that records what was written (no colours: not a TTY). */
export class Recorder {
  text = "";
  isTTY = false;
  write(s: string): boolean {
    this.text += s;
    return true;
  }
}

/** Piped stdin with the given lines already written. */
export function input(...lines: string[]): PassThrough {
  const p = new PassThrough();
  for (const l of lines) p.write(l + "\n");
  return p;
}
