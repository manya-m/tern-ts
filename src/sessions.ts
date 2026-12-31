/** Saved interactive sessions: one JSON file per session under ~/.tern/sessions-ts. */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Usage } from "./budget.js";
import { ternHome } from "./config.js";
import type { Message } from "./llm.js";

// a separate folder from the Python tern's, so neither tries to resume the other's sessions
export function sessionsDir(): string {
  return join(ternHome(), "sessions-ts");
}

function newId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-` +
    randomBytes(2).toString("hex");
}

export class Session {
  id = newId();
  cwd = "";
  model = "";
  title = ""; // first user message, shortened
  messages: Message[] = [];
  usage: Record<string, number> = {};
  updated = 0;

  get path(): string {
    return join(sessionsDir(), `${this.id}.json`);
  }

  save(messages: Message[], usage: Usage, model: string): void {
    this.messages = messages;
    this.usage = usage.toJSON();
    this.model = model;
    if (!this.title) {
      const first = messages.find((m) => m.role === "user")?.content ?? "";
      this.title = String(first).split(/\s+/).filter(Boolean).join(" ").slice(0, 70);
    }
    this.updated = Date.now() / 1000;
    mkdirSync(sessionsDir(), { recursive: true });
    const tmp = this.path.replace(/\.json$/, ".tmp");
    writeFileSync(tmp, JSON.stringify(this));
    renameSync(tmp, this.path);
  }

  toJSON() {
    return { id: this.id, cwd: this.cwd, model: this.model, title: this.title, messages: this.messages, usage: this.usage, updated: this.updated };
  }
}

export function loadSession(id: string): Session {
  const path = join(sessionsDir(), `${id}.json`);
  if (!existsSync(path)) throw new Error(`no saved session '${id}'`);
  return Object.assign(new Session(), JSON.parse(readFileSync(path, "utf8")));
}

export function listSessions(limit = 10): Session[] {
  const dir = sessionsDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json"))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t).slice(0, limit)
    .map(({ f }) => loadSession(f.replace(/\.json$/, "")));
}
